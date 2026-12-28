import { randomInt, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { MuseClient } from 'muse-client'
import { loadCredentials, saveCredentials } from 'muse-client/credentials'
import type { ChatStream, ChatEvent, MuseTransport } from './types.ts'
import type { Room } from './room.ts'
import { Messages } from './room.ts'
import { isJoin } from './commands.ts'

export async function connect(directory: string, vmId?: string | null) {
  return MuseClient.connect({
    credentials:await loadCredentials(directory),
    onCredentials:data=>saveCredentials(data,directory),
    onWarning:console.warn,vmId:vmId||undefined
  })
}

// muse-client 0.4.0 compares all seq values together. A high delta seq
// can hide a later user message. Keep independent cursors per subscription.
interface RawSubscription {
  open(path: string, body: {session_id: string}, options: {signal: AbortSignal}): Promise<{
    status: number; close(): void; body: AsyncIterable<Uint8Array>
  }>
}

async function subscribe(link: MuseTransport, sessionId: string, signal: AbortSignal): Promise<ChatStream> {
  const connection = (link as unknown as {connection?: RawSubscription}).connection
  if (!connection?.open) return link.subscribe({sessionId,signal})
  const response=await connection.open('/chat/subscribe',{session_id:sessionId},{signal})
  if (!(response.status>=200 && response.status<300)) {
    response.close()
    throw Object.assign(new Error('Muse 購読失敗 HTTP '+response.status),{status:response.status})
  }
  return {
    close:()=>response.close(),
    async *[Symbol.asyncIterator]() {
      const decoder=new TextDecoder('utf-8',{fatal:true})
      const last=new Map<string, number>()
      let pending=''
      function parse(line: string): ChatEvent | undefined {
        if (!line.trim()) return
        if (Buffer.byteLength(line)>1048576) throw new Error('Muse イベントが大きすぎます。')
        const raw=JSON.parse(line)
        if (raw?.type!=='event' || typeof raw.event!=='string') return
        const {event,seq,payload}=raw
        if (!payload || typeof payload!=='object') return
        if ([payload.session_id,raw.session_id].some(id=>id && id!==sessionId))
          return {event:'other-session',payload:{},raw:{}}
        const kind=['message.user','message.assistant'].includes(event)?event:
          event.startsWith('delta.')?'delta':null
        if (kind && Number.isSafeInteger(seq) && seq>0) {
          if (seq<=(last.get(kind) ?? 0)) return
          last.set(kind,seq)
        }
        return {event,seq,payload,raw}
      }
      for await (const chunk of response.body) {
        const lines=(pending+decoder.decode(chunk,{stream:true})).split('\n')
        pending=lines.pop() ?? ''
        if (Buffer.byteLength(pending)>1048576) throw new Error('Muse イベントが大きすぎます。')
        for (const line of lines) {
          const ev=parse(line)
          if (ev) yield ev
        }
      }
      const ev=parse(pending+decoder.decode())
      if (ev) yield ev
    }
  }
}

// Keep subscription intake independent from model latency. Only one turn runs at a time.
export async function live({room,dial,signal,log=console.log,delay=300,onVerified=()=>{},waitForJoin=false,autoJoin=false,onControl}: {room: Room; dial: () => Promise<MuseTransport>; signal: AbortSignal; log?: (message: string) => void; delay?: number; onVerified?: () => void; waitForJoin?: boolean; autoJoin?: boolean; onControl?: (join: () => void) => void}) {
  const {state:s,save} = room
  let client: MuseTransport | null = null
  let timer: NodeJS.Timeout | null = null
  let working=false, failures=0, stopped=false
  let joined=autoJoin||!waitForJoin
  let pendingJoin=autoJoin
  const end = Promise.withResolvers<void>()
  const stop = (err?: unknown) => {
    if (stopped) return
    stopped = true
    if (timer) clearTimeout(timer)
    client?.close()
    client = null
    if (err) end.reject(err)
    else end.resolve()
  }
  const shutdown = ()=>stop()
  if (signal.aborted) stop()
  else signal.addEventListener('abort',shutdown,{once:true})
  const pump = () => {
    if (stopped || !joined || timer || working || !client || !s.verified || (!s.queue.length && !s.outgoing)) return
    timer = setTimeout(async()=>{
      timer=null
      if (!client || stopped) return
      working=true
      try { await room.step(()=>client) }
      catch (err) { stop(err) }
      finally { working=false; pump() }
    },delay)
  }
  function announceJoin() {
    if (!joined || !client || !s.verified || stopped) return
    if (!pendingJoin && !room.needsRules()) return
    pendingJoin=false
    room.accept({id:'local-join-'+randomUUID(),from:'user',text:'/codex join'},true)
    pump()
  }
  onControl?.(()=>{
    if (stopped || joined) return
    joined=true
    pendingJoin=true
    announceJoin()
  })
  async function listen() {
    while (!stopped) {
      let link: MuseTransport | undefined, stream: ChatStream | undefined, watch: NodeJS.Timeout | undefined
      try {
        link = await dial()
        if (stopped) return
        if (s.vm && s.vm !== link.vm.id) return stop(new Error('Muse VM が変更されました。接続先を確認してください。'))
        stream = await subscribe(link,s.session,signal)
        if (stopped) return
        const messages = new Messages(s.session)
        const challenge = '接続確認 '+randomInt(100000,1000000)
        client=link
        // A request accepted by the local Mac control socket explicitly names this room.
        // A successful subscription confirms that the side chat exists.
        if (autoJoin && !s.verified) {
          s.verified=true
          s.vm=link.vm.id
          save()
        }
        let events=0,users=0,other=0
        if (!s.verified) {
          log('スマホから対象サイドチャットに次の一行だけを送信してください。\n'+challenge)
          watch=setInterval(()=>{
            if (!stopped && !s.verified) log('[確認待ち] イベント '+events+' / ユーザー発言 '+users+' / 別室 '+other)
          },15000)
          watch.unref()
        }
        else { onVerified(); log(joined?'接続しました。Ctrl+C で停止します。':'待機中。対象チャットで /codex join と送ってください。'); announceJoin(); pump() }
        for await (const ev of stream) {
          if (stopped) break
          failures=0
          try {
            if (!s.verified) {
              events++
              if (ev.event==='other-session') other++
              if (ev.event==='message.user') users++
            }
            const message = messages.read(ev)
            if (!s.verified && !message && ev.event==='message.user')
              log('[確認待ち] ユーザー発言を検出しましたが、本文または発言情報が未確定です。')
            if (!message) continue
            if (!s.verified) {
              if (message.from!=='user') continue
              if (message.text.normalize('NFKC').trim().replace(/^接続確認[ \t]*/, '接続確認 ')!==challenge) {
                log('[確認待ち] 発言を受信しました。最新の「接続確認」と数字を一行で送ってください。')
                continue
              }
              clearInterval(watch)
              s.verified=true
              s.vm=link.vm.id
              s.seen.push(message.id)
              save()
              onVerified()
              announceJoin()
              log(joined?'対象チャットを確認しました。ここから会話を共有します。Ctrl+C で停止します。':'対象チャットを確認しました。/codex join で参加できます。')
            } else {
              if (waitForJoin && message.from==='user') {
                const control=message.text.trim().toLowerCase()
                if (control==='/codex leave') {
                  joined=false
                  pendingJoin=false
                  if (timer) { clearTimeout(timer); timer=null }
                  log('参加を終了しました。/codex join で再参加できます。')
                  continue
                }
                if (isJoin(message)) {
                  if (joined) continue
                  joined=true
                  log('Codex が参加しました。')
                  room.accept(message)
                  pump()
                  continue
                }
              }
              if (!joined) continue
              if (room.accept(message)) {
                log('受信 '+message.from+' / 未処理 '+s.queue.length)
                pump()
              }
            }
          } catch (e) { stop(e); return }
        }
      } catch (error) {
        const e = error as {status?: number; code?: string; name?: string}
        if (stopped) return
        if (e.status===401 || e.status===403 || e.status===404 || failures>=5) throw error
        log('Muse 接続エラー '+(e.code || e.status || e.name))
      } finally {
        clearInterval(watch)
        client=null
        stream?.close()
        link?.close()
      }
      if (stopped) return
      if (++failures>5) throw new Error('Muse との接続を維持できません。')
      const ms = Math.min(30000,1000*2**(failures-1))
      log('Muse 切断。'+ms/1000+' 秒後に再接続します。切断中の発言は再共有してください。')
      await sleep(ms,undefined,{signal})
    }
  }
  listen().catch(stop)
  try { await end.promise }
  finally { signal.removeEventListener('abort',shutdown) }
}
