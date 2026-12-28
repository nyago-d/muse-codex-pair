import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { join,resolve } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync,readFileSync,writeFileSync,unlinkSync,realpathSync,existsSync,statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pairMacOS } from 'muse-client/pairing'
import { loadCredentials } from 'muse-client/credentials'
import { Codex } from './codex.ts'
import { inspectConfig, loadConfig, validSession, prepareRoom } from './config.ts'
import { serveJoin, requestJoin, requestStop } from './control.ts'
import type { RoomConfig } from './config.ts'
import type { MuseTransport } from './types.ts'
import { live,connect } from './live.ts'
import { loadRoom,Room,recover } from './room.ts'

const {positionals:[action,argument],values} = parseArgs({allowPositionals:true,options:{
  session:{type:'string'},cwd:{type:'string'},config:{type:'string'},write:{type:'boolean'},recover:{type:'string'},help:{type:'boolean'},'new-token':{type:'boolean'}
}})
const home = join(homedir(),'.muse-codex-pair')
const credentials = join(home,'device')
const configPath = resolve(values.config ?? join(home,'config.json'))
const controller = new AbortController()
const {signal} = controller
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
process.umask(0o077)

async function prompt(label: string,secret=false) {
  if (!process.stdin.isTTY) throw new Error('Mac の対話型ターミナルから実行してください。')
  const sink = new Writable({write(_data,_encoding,next){next()}})
  const rl = createInterface({input:process.stdin,output:secret?sink:process.stdout,terminal:true})
  rl.on('SIGINT',()=>controller.abort())
  if (secret) process.stdout.write(label)
  try { return (await rl.question(secret?'':label,{signal})).trim() }
  finally { rl.close(); if (secret) console.log() }
}

function lock() {
  const path = join(home,'running.pid')
  try { writeFileSync(path,String(process.pid),{flag:'wx'}) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code!=='EEXIST') throw err
    const pid = Number(readFileSync(path,'utf8'))
    try { process.kill(pid,0) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code!=='ESRCH') throw e
      unlinkSync(path)
      return lock()
    }
    throw new Error('別の中継かペアリングが実行中です。PID '+pid)
  }
  process.on('exit',()=>{
    try { if (readFileSync(path,'utf8')===String(process.pid)) unlinkSync(path) } catch {}
  })
}

async function pair() {
  if (process.platform!=='darwin') throw new Error('Bluetooth ペアリングは macOS 専用です。')
  if (existsSync(join(credentials,'pairing.json'))) {
    await loadCredentials(credentials)
    console.log('この Mac はペアリング済みです。')
    return
  }
  await import('./fix-muse.ts')
  let sdkToken
  if (!existsSync(join(credentials,'sdk_token')) || values['new-token']) {
    console.log('https://gadgets.muse.ai/settings/sdk-tokens で本人用トークンを取得してください。')
    sdkToken = await prompt('SDK トークン（非表示）> ',true)
  }
  console.log('スマホの Muse で Settings → Devices → Developer mode を有効にし、Add Device を選んでください。')
  await pairMacOS({directory:credentials,sdkToken,onProgress:console.log,signal})
  await loadCredentials(credentials)
  console.log('ペアリングが完了しました。')
}

function login(codex: Codex) {
  const result = spawnSync(codex.command,['login','status'],{timeout:15000,windowsHide:true,encoding:'utf8'})
  if (result.error || result.status!==0) throw new Error('Codex CLI を確認できません。codex login status を確認してください。')
}

async function doctor() {
  const codex = new Codex({cwd:process.cwd()})
  console.log('Node',process.version,process.platform)
  for (const line of inspectConfig(configPath)) console.log(line)
  try {
    login(codex)
    const result = await codex.open()
    console.log('Codex ログインと App Server 初期化 OK',result.userAgent)
  } finally { codex.close() }
  console.log('Mac ペアリング環境',process.platform==='darwin' && spawnSync('xcode-select',['-p']).status===0?'OK':'macOS と Xcode Command Line Tools が必要です')
  console.log('Muse 認証ファイル',existsSync(join(credentials,'pairing.json'))?'あり':'未作成')
}

function validateFolder(cwd: string) {
  if (!statSync(cwd).isDirectory() || cwd===homedir() || cwd==='/' || cwd===home || cwd.startsWith(home+'/'))
    throw new Error('プロジェクト専用のフォルダを指定してください。')
}

// One registered Gadget connection can carry multiple independent subscriptions.
function sharedDial() {
  let current: { promise: ReturnType<typeof connect>; users: number } | undefined
  return async (vm?: string | null): Promise<MuseTransport> => {
    const entry = current ??= {promise: connect(credentials,vm), users: 0}
    entry.users++
    try {
      const link = await entry.promise
      let released=false
      return {
        vm: link.vm,
        // The raw subscription decoder needs the SDK's internal connection.
        ...{connection: (link as unknown as {connection: unknown}).connection},
        subscribe: link.subscribe.bind(link),
        sendMessage: link.sendMessage.bind(link),
        close() {
          if (released) return
          released=true
          if (--entry.users===0) {
            if (current===entry) current=undefined
            link.close()
          }
        }
      }
    } catch (error) {
      if (--entry.users===0 && current===entry) current=undefined
      throw error
    }
  }
}

async function runRoom({session,cwd}: RoomConfig, write: boolean, network: boolean, waitForJoin: boolean,
                       dial: (vm?: string | null) => Promise<MuseTransport>, onControl?: (join: () => void) => void) {
  validateFolder(cwd)
  const previous = join(home,'last.json')
  const stateId=waitForJoin?sha(session+'\0'+cwd):sha(session)
  const store = loadRoom(join(home,stateId+'.json'),session,cwd)
  const {state:s,save} = store
  const codex = new Codex({cwd,write,network,configPath:waitForJoin?configPath:undefined})
  const device = sha((await loadCredentials(credentials)).deviceId)
  if (s.device && s.device!==device) throw new Error('登録時と異なるペアリングです。')
  s.device=device
  recover(store,values.recover)
  const log = (message: string) => console.log(waitForJoin?'['+session+'] '+message:message)
  log('作業フォルダ '+cwd+' / Codex '+(write?'編集可能':'読み取り専用')+' / 通信 '+(network?'可':'不可'))
  if (signal.aborted) return
  try {
    await codex.open()
    const room = new Room({...store,codex,log})
    await live({room,dial:()=>dial(s.vm),signal,log,waitForJoin,autoJoin:waitForJoin,onControl,onVerified(){
      if (!waitForJoin) writeFileSync(previous,JSON.stringify({session,cwd}),{mode:0o600})
    }})
  } finally { codex.close() }
}

async function start() {
  const config = !values.session && !values.cwd ? loadConfig(configPath,values.write) : undefined
  if (values.config && !config) throw new Error('設定ファイルが見つかりません。')
  if (config) {
    validateFolder(config.workspace)
    login(new Codex({cwd:config.workspace}))
    if (!existsSync(join(credentials,'pairing.json'))) await pair()
    const write=config.write || !!values.write
    if (!config.write && values.write && await prompt('呼び出された部屋で編集を許可する場合は WRITE > ')!=='WRITE')
      throw new Error('編集を許可せず終了しました。')
    const dial=sharedDial()
    const active=new Map<string,{cwd: string; task: Promise<void>; join?: () => void}>()
    await serveJoin(home,signal,session=>{
      if (signal.aborted) throw new Error('中継が終了しています。')
      const existing=active.get(session)
      if (existing) {
        existing.join?.()
        return '参加を受付済みです。作業フォルダ: '+existing.cwd
      }
      const room=prepareRoom(config.workspace,session)
      const entry: {cwd: string; task: Promise<void>; join?: () => void}={cwd:room.cwd,task:Promise.resolve()}
      active.set(session,entry)
      entry.task=runRoom(room,write,config.network,true,dial,joinRoom=>{entry.join=joinRoom}).catch(error=>{
        console.error('['+session+'] 停止:',String(error instanceof Error?error.message:error).replace(/mgst_\S+/g,'[redacted]'))
      }).finally(()=>active.delete(session))
      return '参加を受け付けました。作業フォルダ: '+room.cwd
    },()=>console.log('参加受付中。作業ルート '+config.workspace+' / Codex '+(write?'編集可能':'読み取り専用')+' / 通信 '+(config.network?'可':'不可')),()=>controller.abort())
    await Promise.allSettled([...active.values()].map(entry=>entry.task))
    return
  }
  const previous=join(home,'last.json')
  const last=existsSync(previous)?JSON.parse(readFileSync(previous,'utf8')):{}
  const folder=last.cwd||process.cwd()
  const cwd=realpathSync(resolve(values.cwd||await prompt('作業フォルダの絶対パス ['+folder+'] > ')||folder))
  const prior=last.cwd===cwd?last.session:''
  const session=values.session||await prompt('既存の Muse サイドチャット ID '+(prior?'['+prior+'] ':'')+'> ')||prior
  if (!session || !validSession(session)) throw new Error('サイドチャット ID を確認してください。')
  validateFolder(cwd)
  login(new Codex({cwd}))
  if (!existsSync(join(credentials,'pairing.json'))) await pair()
  if (values.write && await prompt('この部屋で編集を許可する場合は WRITE > ')!=='WRITE')
    throw new Error('編集を許可せず終了しました。')
  await runRoom({session,cwd},!!values.write,false,false,sharedDial())
}

async function main() {
  if (values.help || !action) {
    console.log('node src/bridge.ts doctor | pair | join ROOM_ID | stop | start [--config PATH] [--session ID] [--cwd PATH] [--write] [--recover skip|retry]')
    return
  }
  if (action==='doctor') return doctor()
  if (action==='stop') {
    console.log(await requestStop(home))
    return
  }
  if (action==='join') {
    console.log(await requestJoin(home,values.session??argument??''))
    return
  }
  if (!['start','pair'].includes(action)) throw new Error('コマンドを確認してください。')
  mkdirSync(home,{recursive:true,mode:0o700})
  lock()
  process.on('SIGINT',()=>controller.abort())
  process.on('SIGTERM',()=>controller.abort())
  if (action==='pair') await pair()
  else await start()
}

main().catch(err=>{
  if (!signal.aborted) {
    console.error('停止:',String(err instanceof Error ? err.message : err).replace(/mgst_\S+/g,'[redacted]').slice(0,500))
    process.exitCode=1
  }
}).finally(()=>{
  // Do not leave a BLE/socket handle running after a terminal error.
  if (signal.aborted || process.exitCode) setTimeout(()=>process.exit(process.exitCode||0),500).unref()
})
