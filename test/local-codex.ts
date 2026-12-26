/** Offline integration test with synthetic messages and a loopback model. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Codex } from '../src/codex.ts'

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
  assert.equal(requests[1].reasoning.effort,'high')
  assert.equal(requests[1].model,'gpt-5.4')
  console.log('OK: 再起動後も前回の発言と返答を保持')
} finally { server.close();server.closeAllConnections() }
