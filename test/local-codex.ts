/** Offline integration test with synthetic messages and a loopback model. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { Codex } from '../src/codex.ts'
import { loadConfig, prepareRoom } from '../src/config.ts'
import { loadRoom, Room } from '../src/room.ts'

const home = realpathSync(mkdtempSync(join(tmpdir(),'muse-codex-test-')))
const cwd = join(home,'project')
mkdirSync(cwd)
const requests: {input: unknown; reasoning: {effort: string}; model: string}[]=[]
const server=createServer(async(req,res)=>{
  if (!req.url?.endsWith('/responses')) { res.writeHead(404);res.end();return }
  let body=''
  for await (const chunk of req) body+=chunk
  requests.push(JSON.parse(body))
  const id='resp_'+requests.length
  const item={id:'msg_'+requests.length,type:'message',role:'assistant',phase:'final_answer',
    status:'completed',content:[{type:'output_text',text:JSON.stringify({action:'speak',text:'返信'+requests.length}),annotations:[]}]}
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
  const emit=(type: string,params: Record<string, unknown>)=>res.write('data: '+JSON.stringify({type,...params})+'\n\n')
  emit('response.created',{response:{id,status:'in_progress'}})
  emit('response.output_item.added',{output_index:0,item:{...item,content:[],status:'in_progress'}})
  emit('response.output_item.done',{output_index:0,item})
  emit('response.completed',{response:{id,status:'completed',output:[item]}})
  res.end()
})
await new Promise<void>(done=>server.listen(0,'127.0.0.1',()=>done()))
const address=server.address()
assert.ok(address && typeof address !== 'string')
writeFileSync(join(home,'config.toml'),[
  'model = "gpt-5.4"',
  'model_provider = "fixture"',
  '[model_providers.fixture]',
  'name = "Local fixture"',
  'base_url = "http://127.0.0.1:'+address.port+'/v1"',
  'wire_api = "responses"',
  'request_max_retries = 0',
  'stream_max_retries = 0',
  'supports_websockets = false'
].join('\n'))
const env: NodeJS.ProcessEnv = {CODEX_HOME:home}
for (const k of ['SystemRoot','PATH','HOME','TMP','TEMP','USERPROFILE','LOCALAPPDATA','PAIR_DEBUG','APPDATA','PATHEXT'])
  if(process.env[k]) env[k]=process.env[k]
let thread: string | undefined
try {
  for (const n of [1,2]) {
    const c=new Codex({cwd,env,timeout:20000})
    try {
      await c.open()
      thread=await c.attach(thread)
      if (n===1) {
        const models=await c.models()
        console.log('OK model/list',models.length)
      }
      const reply=await c.ask([{from:'user',id:String(n),text:'相談'+n}],
        n===2?{model:'gpt-5.4',effort:'high'}:undefined)
      assert.equal(reply,'返信'+n)
      console.log('OK',n===1?'thread/start':'thread/resume',reply)
    } finally { c.close() }
  }
  assert.match(JSON.stringify(requests[1].input),/相談1/)
  assert.match(JSON.stringify(requests[1].input),/返信1/)
  assert.match(JSON.stringify(requests[1].input),/相談2/)
  assert.match(JSON.stringify(requests[1].input),/Museから自発的に始めた相談/)
  assert.match(JSON.stringify(requests[1].input),/同意・お礼・完了報告/)
  assert.equal(requests[1].reasoning.effort,'high')
  assert.equal(requests[1].model,'gpt-5.4')
  console.log('OK: 再起動後も前回の発言と返答を保持')
  for (const write of [false,true]) {
    const codex=new Codex({cwd,env,write,network:true,timeout:20000})
    try {
      await codex.open()
      const id=await codex.attach()
      await codex.ask([{id:'net',from:'user',text:'通信設定を確認'}])
      const input=JSON.stringify(requests.at(-1)!.input)
      assert.match(input,/GitHubの読み取り/)
      assert.doesNotMatch(input,/外部送信は禁止/)
      assert.equal(await codex.attach(id),id)
      console.log('OK: 通信可 / '+(write?'編集可能':'読み取り専用')+' / 新規・再開')
    } finally { codex.close() }
  }
  if (process.platform==='darwin') {
    const load=()=>loadRoom(join(home,'room.json'),'side',cwd)
    const store=load()
    store.state.thread=thread
    store.state.threadWrite=false
    store.save()
    // A pending reply is delivered before the next queued message, even after restart.
    let sent=0
    const client=()=>({async sendMessage(){return {messageId:'ack'+ ++sent}}})
    for (const [i,write] of [true,true,false].entries()) {
      const codex=new Codex({cwd,env,write,timeout:20000})
      try {
        await codex.open()
        const room=new Room({...load(),codex})
        room.accept({id:'join'+i,from:'user',text:'/codex join'})
        await room.step(client)
        const changed=thread!==room.state.thread
        assert.equal(changed,i!==1)
        thread=room.state.thread!
        room.accept({id:'msg'+i,from:'user',text:'検証'+i})
        const before=requests.length
        await room.step(client)
        assert.equal(room.state.outgoing,null)
        assert.equal(room.state.queue.length,0)
        assert.equal(requests.length,before+1)
        const input=JSON.stringify(requests.at(-1)!.input)
        assert.match(input,write?/編集・テスト可/:/調査と相談のみ/)
        assert.doesNotMatch(input,write?/調査と相談のみ/:/編集・テスト可/)
        assert.match(input,new RegExp('検証'+i))
        assert.doesNotMatch(input,/相談1/)
        if (i===1) assert.match(input,/検証0/)
        if (i===2) assert.doesNotMatch(input,/検証0|検証1/)
        console.log('OK: '+(write?'編集可能':'読み取り専用')+' / '+(changed?'新規':'再開')+' / 指示文を確認')
      } finally { codex.close() }
    }
    checkMacSandbox(new Codex({cwd}).command)
  }
} finally { server.close();server.closeAllConnections() }

function checkMacSandbox(command: string) {
  // Use a disposable config outside TMPDIR, which is writable in workspace-write.
  const fixture=mkdtempSync(join(homedir(),'.muse-codex-test-'))
  const workspace=join(fixture,'workspace')
  mkdirSync(workspace)
  const path=join(fixture,'config.json')
  const original=JSON.stringify({workspace,write:true,network:true})
  writeFileSync(path,original)
  const config=loadConfig(path)!
  assert.equal(config.write,true)
  assert.equal(config.network,true)
  const room=prepareRoom(config.workspace,'side-test')
  const probe=spawnSync(command,[
    'sandbox','macos','--full-auto','--','/bin/sh','-c',
    'printf ok > room.txt || exit 1; if printf changed > "$1"; then exit 2; fi',
    'probe',path
  ],{cwd:room.cwd,env,encoding:'utf8',timeout:20000})
  if (probe.error) throw probe.error
  assert.equal(probe.status,0,probe.stderr)
  assert.equal(readFileSync(join(room.cwd,'room.txt'),'utf8'),'ok')
  assert.equal(readFileSync(path,'utf8'),original)
  console.log('OK: 部屋内の書き込みを許可し、設定ファイルへの書き込みを拒否')
}
