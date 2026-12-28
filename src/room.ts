import { transcriptText } from 'muse-client'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import type { Message, RoomState, RoomStore, CodexSession, ChatEvent, MuseTransport } from './types.ts'
import { command, isCommand, isJoin } from './commands.ts'

const hour = 60 * 60 * 1000
const conversationGap = 60 * 1000
const rulesVersion = 1

export class Messages {
  parts = new Map<string, string>()
  session: string
  constructor(session: string) { this.session = session }
  read({event, payload:p, raw={}}: ChatEvent): Message | undefined {
    if (!p || [p.session_id,raw.session_id].some(s => s && s !== this.session)) return
    const id = p.message_id || raw.message_id || p.id
    if (typeof id !== 'string' || !id || id.length>512) return
    const user = event === 'message.user'
    if (p.role && p.role !== (user?'user':'assistant')) return
    if (event === 'delta.text_append') {
      const text = (this.parts.get(id) || '') + (typeof p.text==='string'?p.text:'')
      if (text.length > 65536) throw new Error('Muse の発言が長すぎます。')
      this.parts.set(id,text)
      if (this.parts.size > 32) this.parts.delete(this.parts.keys().next().value!)
      return
    }
    if (!user && !['message.assistant','delta.message_done'].includes(event)) return
    if (p.display_text_ready === false && event !== 'delta.message_done') return
    const text = [p.display_text,!user && transcriptText(p.transcript,id),p.content,p.text,this.parts.get(id)]
      .find((v): v is string => typeof v==='string' && !!v.trim())
    this.parts.delete(id)
    if (!text) return
    if (Buffer.byteLength(text)>65536) throw new Error('Muse の発言が長すぎます。')
    return {id,from:user?'user':'muse',text,replyTo:typeof (p.reply_to_message_id || p.parent_message_id) === 'string' ? (p.reply_to_message_id || p.parent_message_id) as string : undefined}
  }
}

export function loadRoom(path: string, session: string, cwd: string): RoomStore {
  const state: RoomState = existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) :
    {session,cwd,thread:null,seen:[],queue:[],verified:false,vm:null,device:null}
  if (state.session !== session || state.cwd !== cwd) throw new Error('同じ部屋では元の作業フォルダを使ってください。')
  const save = () => {
    const tmp = path+'.tmp'
    writeFileSync(tmp,JSON.stringify(state),{mode:0o600,flush:true})
    renameSync(tmp,path)
  }
  return {state,save}
}

export class Room {
  state: RoomState
  save: () => void
  codex: CodexSession
  log: (message: string) => void
  steering?: Promise<void> | null
  constructor({state,save,codex,log=console.log}: RoomStore & {codex: CodexSession; log?: (message: string) => void}) {
    this.state=state
    this.save=save
    this.codex=codex
    this.log=log
  }

  private async ensureThread() {
    if (this.codex.thread) return
    const s=this.state
    const write=this.codex.write===true
    const network=this.codex.network===true
    // Older bridge versions always disabled network access.
    const replace=!!s.thread && (s.threadWrite!==write || (s.threadNetwork ?? false)!==network)
    const thread=await this.codex.attach(replace ? null : s.thread)
    if (!thread) throw new Error('Codex のスレッドを取得できません。')
    if (replace) {
      const reason=s.threadWrite===undefined ? '以前の権限が未記録のため' : '権限が変更されたため'
      s.threadNotice=reason+'、新しいCodexスレッドを開始しました。以前の会話は引き継がれません。'
      delete s.lastReplyHash
      this.log(s.threadNotice)
    }
    s.thread=thread
    s.threadWrite=write
    s.threadNetwork=network
    this.save()
  }

  // Count model requests, including listen, rather than visible replies.
  private allowMuseCall(now: number) {
    const s=this.state
    if (s.musePaused) return false
    const calls=(s.museCalls ?? []).filter(time=>now-time<hour)
    calls.push(now)
    s.museCalls=calls
    const recent=calls.slice(-6)
    const consecutive=recent.length===6 && recent.every((time,i)=>i===0 || time-recent[i-1]<conversationGap)
    if (consecutive || calls.length>=20) {
      s.musePaused=true
      this.log('Museからの問い合わせが続いたため、次のユーザー発言までCodexへの問い合わせを一時停止します。')
    }
    return true
  }

  needsRules() {
    const s=this.state
    return s.rulesVersion!==rulesVersion && s.outgoing?.rulesVersion!==rulesVersion && !s.queue.some(isJoin)
  }

  accept(message: Message | undefined, localJoin=false) {
    const s = this.state
    if (!message || s.seen.includes(message.id)) return false
    // Marked posts may echo even before the Link acknowledgement arrives.
    if (message.from==='user' && /^\[Codex(?: #[0-9a-f]{12})?\]/.test(message.text.trimStart())) return false
    if (s.queue.length>=100) throw new Error('未処理の発言が100件に達しました。')
    if (message.from==='user' && !localJoin) {
      delete s.musePaused
      delete s.museCalls
    }
    s.seen = [...s.seen.slice(-2047),message.id]
    s.queue.push(message)
    // Keep the ordering of intervening Muse observations when a human corrects a running turn.
    if (message.from==='user' && s.active && this.codex.turn?.id && !this.steering) {
      const extra = s.queue.slice(s.active)
      if (extra.length<=8 && !extra.some(isCommand)) {
        s.active += extra.length
        this.save()
        this.steering = this.codex.steer(extra).then(accepted=>{
          if (!accepted) s.active=(s.active ?? 0)-extra.length
          this.save()
        })
        this.steering.catch(()=>{}) // handled at the turn boundary
      }
    }
    this.save()
    return true
  }

  async step(client: () => Pick<MuseTransport, 'sendMessage'> | null | undefined) {
    const s = this.state
    if (s.uncertain || s.active) throw new Error('前回の処理結果が不明です。回復手順を確認してください。')
    if (!s.outgoing) {
      if (!s.queue.length) return
      await this.ensureThread()
      const boundary=s.queue.findIndex(isCommand)
      let text
      let announcesRules=false
      if (boundary===0) {
        text=await command(s,this.codex)
        const request=s.queue.shift()!
        if (isJoin(request)) {
          announcesRules=true
          text+='\nMuse、気づいたことがあればいつでも相談してください。話がまとまったら、確認やお礼の往復は省きましょう。'
        }
      } else {
        const batch = s.queue.slice(0,boundary<0?8:Math.min(8,boundary))
        if (batch.every(m=>m.from==='muse') && !this.allowMuseCall(Date.now())) {
          s.queue.splice(0,batch.length)
          this.save()
          return
        }
        s.active = batch.length
        this.save()
        text = await this.codex.ask(batch,s.selection)
        await this.steering
        this.steering = null
        const handled=s.queue.splice(0,s.active ?? 0)
        s.active = 0
        if (handled.some(m=>m.from==='user')) delete s.lastReplyHash
        if (text) {
          const hash=createHash('sha256').update(text.normalize('NFKC').replace(/\s+/g,'')).digest('hex')
          if (s.lastReplyHash===hash) {
            this.log('同じ返答の再投稿を省略しました。')
            text=''
          } else s.lastReplyHash=hash
        }
      }
      if (text) {
        const notice=s.threadNotice ? '\n'+s.threadNotice : ''
        s.outgoing = {createdAt:new Date().toISOString(),body:'[Codex] '+text+notice}
        if (announcesRules) s.outgoing.rulesVersion=rulesVersion
        delete s.threadNotice
      } else this.log('Codex は聞き手に回りました。')
      this.save()
    }
    const link=client()
    if (!s.outgoing || !link) return
    s.uncertain = true
    this.save()
    const ack = await link.sendMessage(s.outgoing.body,{sessionId:s.session,signal:AbortSignal.timeout(45000)})
    const r = (ack.raw?.result ?? ack.raw) as Record<string, unknown> | undefined
    if (!ack.messageId || (r?.session_id && r.session_id !== s.session) || r?.is_thread===false)
      throw new Error('Muse の送信確認が一致しません。')
    s.seen = [...s.seen.slice(-2047),ack.messageId]
    // A normalized echo may already be queued; discard it before the next turn.
    s.queue = s.queue.filter(m=>m.id!==ack.messageId)
    this.log('Codex 投稿済み '+new Date().toISOString())
    if (s.outgoing.rulesVersion!==undefined) s.rulesVersion=s.outgoing.rulesVersion
    s.outgoing = null
    s.uncertain = false
    this.save()
  }
}

export function recover({state:s,save}: RoomStore, decision?: string) {
  if (!s.uncertain && !s.active) return
  if (!['retry','skip'].includes(decision ?? '')) {
    const reference = s.outgoing?.createdAt ?? (s.outgoing?.tag ? '#'+s.outgoing.tag : '')
    const target = s.uncertain ? 'Muse 投稿 '+reference : 'Codex 処理 '+s.active+'件'
    throw new Error(target+' の結果が不明です。履歴と変更を確認し、--recover skip または --recover retry を指定してください。')
  }
  if (decision==='skip') {
    if (s.uncertain) s.outgoing = null
    else s.queue.splice(0,s.active ?? 0)
  }
  s.active = 0
  s.uncertain = false
  save()
}
