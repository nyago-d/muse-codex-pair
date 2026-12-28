import type { Message, ChatEvent, ModelSelection, CodexSession, RoomStore, MuseTransport } from '../src/types.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Room,Messages,loadRoom,recover } from '../src/room.ts'
import { live } from '../src/live.ts'
import { Codex } from '../src/codex.ts'
import { inspectConfig, loadConfig, prepareRoom } from '../src/config.ts'
import { serveJoin, requestJoin, requestStop } from '../src/control.ts'

const evt=(event: string,p: Record<string, unknown>,session_id='side'): ChatEvent=>({event,payload:{message_id:'m1',session_id,...p}})
const user=(id: string,text='条件'): Message=>({from:'user',id,text})
const muse=(id: string): Message=>({from:'muse',id,text:'Museの仮説'})
const catalog=async()=>[
  {model:'first',choices:['low','medium'],effort:'low'},
  {model:'second',choices:['medium','high'],effort:'medium'}
]
const make=(ask: CodexSession['ask']=async()=>'',store: RoomStore={state:{session:'side',seen:[],queue:[],verified:true},save(){}})=>{
  const codex: CodexSession = {thread:null,async attach(id){return this.thread=id||'thread'},ask,async models(){return []},async steer(){return false}}
  return new Room({...store,codex,log(){}})
}

test('コマンドで会話を区切り、同じ部屋の再起動後も選択を保持してリセットできる',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pair-model-'))
  const load=()=>loadRoom(join(dir,'state.json'),'side',dir)
  const calls: [string, ModelSelection | undefined][]=[],sent: string[]=[]
  const client=()=>({async sendMessage(body: string){return {messageId:'ack'+sent.push(body)}}})
  const open=()=>{
    const room=make(async (batch,choice)=>{calls.push([batch[0].text,choice]);return ''},load())
    Object.assign(room.codex,{initial:{model:'first',effort:'low'},models:catalog})
    return room
  }
  let room=open()
  for (const [i,text] of ['前','/codex model second high','後'].entries()) room.accept(user(String(i),text))
  await room.step(client)
  await room.step(client)
  room=open()
  await room.step(client)
  assert.deepEqual(calls,[['前',undefined],['後',{model:'second',effort:'high'}]])
  for(const cmd of ['effort medium','models','reset','status']){
    room.accept(user(cmd,'/codex '+cmd))
    await room.step(client)
  }
  assert.match(sent[1],/second.*medium/)
  assert.match(sent[2],/first.*low/)
  assert.match(sent[4],/first.*low/)
  assert.equal(calls.length,2)
})

test('権限が変わる場合だけ新しい指示でスレッドを開始し、参加時に通知する',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'pair-mode-')))
  const load=()=>loadRoom(join(dir,'state.json'),'side',dir)
  const sent:string[]=[]
  const logs:string[]=[]
  let created=0
  for (const [i,write] of [false,true,true,false,false].entries()) {
    const codex=new Codex({cwd:dir,write})
    const old=load().state.thread
    const change=i>0 && write!==load().state.threadWrite
    codex.request=async(method,params)=>{
      assert.equal(method,old && !change?'thread/resume':'thread/start')
      assert.equal(params.threadId,change?undefined:old??undefined)
      assert.match(String(params.developerInstructions),write?/編集・テスト可/:/調査と相談のみ/)
      assert.doesNotMatch(String(params.developerInstructions),write?/調査と相談のみ/:/編集・テスト可/)
      return {thread:{id:params.threadId??'thread-'+ ++created},cwd:dir,approvalPolicy:'never',
        sandbox:{type:write?'workspaceWrite':'readOnly',networkAccess:false,writableRoots:[]}}
    }
    const room=new Room({...load(),codex,log:line=>logs.push(line)})
    room.accept(user(String(i),'/codex join'))
    await room.step(()=>({async sendMessage(body){sent.push(body);return {messageId:'ack'+i}}}))
    assert.equal(load().state.threadWrite,write)
    assert.equal(load().state.thread,change||!old?'thread-'+created:old)
    assert.equal(sent[i].includes('以前の会話は引き継がれません'),change)
  }
  assert.equal(created,3)
  assert.equal(logs.filter(line=>line.includes('権限が変更されたため')).length,2)
})

test('通信の変更時だけスレッドを切り替え、実際の権限が一致しない場合は拒否する',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'pair-network-')))
  const load=()=>loadRoom(join(dir,'state.json'),'side',dir)
  const store=load()
  store.state.thread='old'
  store.state.threadWrite=false
  store.save()
  for (const [i,network] of [false,true,true,false].entries()) {
    const codex=new Codex({cwd:dir,network})
    const old=load().state.thread
    const change=i===1 || i===3
    codex.request=async(method,params)=>{
      assert.equal(method,change?'thread/start':'thread/resume')
      assert.equal(params.threadId,change?undefined:old)
      assert.match(String(params.developerInstructions),network?/GitHubの読み取り/:/外部送信は禁止/)
      const id=change?'new-'+i:old
      return {thread:{id},cwd:dir,approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:network}}
    }
    const room=new Room({...load(),codex,log(){}})
    room.accept(user(String(i),'/codex join'))
    await room.step(()=>({async sendMessage(body){
      assert.ok(body.includes('通信 '+(network?'可':'不可')))
      assert.equal(body.includes('以前の会話は引き継がれません'),change)
      return {messageId:'ack'+i}
    }}))
    assert.equal(load().state.threadNetwork,network)
    assert.equal(load().state.thread===old,!change)
  }
  for (const network of [false,true]) {
    const codex=new Codex({cwd:dir,network})
    codex.request=async()=>({thread:{id:'wrong'},cwd:dir,approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:!network}})
    await assert.rejects(codex.attach(),/権限が一致しません/)
  }
})

test('旧版の権限未記録スレッドは一度だけ作り直し、モデル設定を維持する',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pair-legacy-'))
  const load=()=>loadRoom(join(dir,'state.json'),'side',dir)
  const store=load()
  store.state.thread='legacy'
  store.state.selection={model:'first',effort:'low'}
  store.save()
  for (const i of [0,1]) {
    const room=make(undefined,load())
    room.codex.attach=async id=>{
      assert.equal(id,i===0?null:'new')
      return room.codex.thread='new'
    }
    room.accept(user(String(i),'/codex join'))
    await room.step(()=>({async sendMessage(body){
      assert.equal(body.includes('以前の権限が未記録'),i===0)
      return {messageId:'ack'+i}
    }}))
    assert.equal(load().state.threadWrite,false)
    assert.deepEqual(load().state.selection,store.state.selection)
  }
})

test('未対応のモデルや強度、Museからのコマンドでは設定を変更しない',async()=>{
  const room=make()
  Object.assign(room.codex,{initial:{model:'first',effort:'low'},models:catalog})
  for(const cmd of ['model unknown','effort high','model first low extra']){
    room.accept(user(cmd,'/codex '+cmd))
    await room.step(()=>({sendMessage:async()=>({messageId:'ack'+cmd})}))
  }
  room.accept({...muse('m'),text:'/codex model second'})
  await room.step(()=>null)
  assert.equal(room.state.selection,undefined)
})

test('発言の原文・親IDを保持し、別の部屋・ツール・未確定イベントを除外',()=>{
  const m=new Messages('side')
  assert.equal(m.read(evt('message.user',{text:'別件'},'other')),undefined)
  assert.equal(m.read(evt('message.assistant',{text:'下書き',display_text_ready:false})),undefined)
  assert.equal(m.read(evt('message.user',{role:'tool',text:'private'})),undefined)
  assert.equal(m.read(evt('task.status',{text:'running'})),undefined)
  assert.deepEqual(m.read(evt('message.user',{content:'  原文\nA  B',parent_message_id:'p'})),
    {id:'m1',from:'user',text:'  原文\nA  B',replyTo:'p'})
})

test('差分を組み立て、構造化本文では該当する回答だけを取得',()=>{
  const m=new Messages('side')
  for(const text of ['答','え']) assert.equal(m.read(evt('delta.text_append',{text})),undefined)
  assert.equal(m.read(evt('delta.message_done',{}))?.text,'答え')
  const messages=[{role:'assistant',id:'m1',content:[{type:'text',text:'回答'}]},
    {role:'assistant',id:'other',content:[{type:'text',text:'別の回答'}]}]
  assert.equal(m.read(evt('message.assistant',{transcript:{messages}}))?.text,'回答')
})

test('宛名なしの入力も転送、生成中に届いた発言は次の処理に残す',async()=>{
  const calls: Message[][]=[]
  const room=make(async batch=>{
    calls.push(batch)
    if (calls.length===1) room.accept(muse('m'))
    return ''
  })
  const say=user('u','オフラインでも動かしたい')
  room.accept(say)
  assert.equal(room.accept(say),false)
  await room.step(()=>null)
  await room.step(()=>null)
  assert.deepEqual(calls,[[say],[muse('m')]])
  assert.equal(room.state.queue.length,0)
})

test('送信確認前後に戻った投稿を本文とIDで抑制し、人の発言を残す',async()=>{
  const room=make(async()=> '相談です')
  room.accept(user('u'))
  const link={async sendMessage(text: string,{sessionId}: {sessionId: string}){
    assert.equal(sessionId,'side')
    assert.equal(text,'[Codex] 相談です')
    assert.equal(room.accept(user('old','[Codex #0123456789ab] 旧形式')),false)
    assert.equal(room.accept(user('echo',text)),false)
    room.accept(user('own','整形済みの本文'))
    room.accept(user('real','新しい条件'))
    return {messageId:'own',raw:{result:{session_id:'side'}}}
  }}
  await room.step(()=>link)
  assert.equal(room.accept(user('own')),false)
  assert.deepEqual(room.state.queue,[user('real','新しい条件')])
})

test('Museから相談を始め、必要な間は会話を続け、合意後は黙って新しい相談に応じる',async()=>{
  const answers=['原因は？','ログを見ましょう','この修正でよさそうです','','別件を確認します']
  const room=make(async()=>answers.shift()!)
  const sent:string[]=[]
  const link={async sendMessage(body:string){sent.push(body);return {messageId:'ack'+sent.length}}}
  for (const [i,text] of ['エラーが出ました','再現しました','ログを確認しました','了解です','もう一つ相談です'].entries()){
    room.accept({...muse(String(i)),text})
    await room.step(()=>link)
  }
  assert.deepEqual(sent,['[Codex] 原因は？','[Codex] ログを見ましょう','[Codex] この修正でよさそうです','[Codex] 別件を確認します'])
})

test('Museだけの問い合わせが続くと聞き手のターンも数え、再起動後も人の発言まで停止する',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pair-muse-limit-'))
  const load=()=>loadRoom(join(dir,'state.json'),'side',dir)
  const calls: string[]=[]
  const open=()=>make(async messages=>{calls.push(messages[0].id);return ''},load())
  let room=open()
  for (let i=0;i<6;i++) {
    room.accept({...muse(String(i)),text:'そうですね。私も同意します。'})
    await room.step(()=>null)
  }
  assert.equal(calls.length,6)
  room=open()
  room.accept(user('local-join','/codex join'),true)
  await room.step(()=>({async sendMessage(){return {messageId:'join-ack'}}}))
  assert.equal(room.state.musePaused,true)
  room.accept(muse('paused'))
  await room.step(()=>null)
  assert.equal(calls.length,6)
  assert.equal(room.state.queue.length,0)
  room.accept(user('resume'))
  await room.step(()=>null)
  room.accept(muse('new'))
  await room.step(()=>null)
  assert.deepEqual(calls.slice(6),['resume','new'])
})

test('間隔が空いても1時間内のMuseの問い合わせが20回に達すると停止する',async t=>{
  t.mock.timers.enable({apis:['Date'],now:0})
  let calls=0
  const room=make(async()=>{calls++;return ''})
  for (let i=0;i<21;i++) {
    room.accept(muse(String(i)))
    await room.step(()=>null)
    t.mock.timers.tick(120000)
  }
  assert.equal(calls,20)
  assert.equal(room.state.musePaused,true)
})

test('同じ返答の繰り返しを抑え、人の新しい発言には返事をする',async()=>{
  let count=0
  const room=make(async()=> '案')
  const link={async sendMessage(){return {messageId:'ack'+ ++count}}}
  for (const m of [user('0'),muse('1'),muse('2'),muse('3')]) {
    room.accept(m)
    await room.step(()=>link)
  }
  assert.equal(count,1)
  room.accept(user('4'))
  await room.step(()=>link)
  assert.equal(count,2)
})

test('送達不明の投稿は再起動時にも保留。skip は再送せず別の発言を保持',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pair-room-'))
  const load=()=>loadRoom(join(dir,'state.json'),'side',dir)
  const room=make(async()=> '投稿',load())
  room.accept(user('1'))
  const fail={async sendMessage(){throw new Error('offline')}}
  await assert.rejects(room.step(()=>fail),/offline/)
  room.accept(muse('2'))
  assert.throws(()=>recover(load()),/recover/)
  assert.equal(load().state.thread,'thread')
  recover(load(),'skip')
  assert.equal(load().state.outgoing,null)
  assert.deepEqual(load().state.queue,[muse('2')])
  assert.throws(()=>loadRoom(join(dir,'state.json'),'side','elsewhere'),/フォルダ/)
})

test('切断時に作った返答は未送信として保持。明示的な再送で再生成しない',async()=>{
  let generated=0
  const room=make(async()=>String(++generated))
  room.accept(user('1'))
  await room.step(()=>null)
  const body=room.state.outgoing!.body
  const bad={async sendMessage(){return {messageId:'x',raw:{session_id:'other'}}}}
  await assert.rejects(room.step(()=>bad),/一致/)
  recover(room,'retry')
  await room.step(()=>({async sendMessage(text){
    assert.equal(text,body)
    return {messageId:'ok'}
  }}))
  assert.equal(generated,1)
})

test('モデル失敗後は明示的な回復まで二重実行しない',async()=>{
  const room=make(async()=>{throw new Error('failure')})
  room.accept(user('1'))
  await assert.rejects(room.step(()=>null),/failure/)
  await assert.rejects(room.step(()=>null),/不明/)
  recover(room,'retry')
  assert.equal(room.state.queue.length,1)
})

for (const accepted of [true,false]) {
  test('途中の補足は順番を保ち、'+(accepted?'受理されたら重複させない':'拒否されたら次のターンに残す'),async()=>{
    const room=make(async()=>{
      room.codex.turn={id:'active'}
      room.accept(muse('m'))
      room.accept(user('extra'))
      room.codex.turn=null
      return ''
    })
    room.codex.steer=async extra=>{
      assert.deepEqual(extra.map(m=>m.id),['m','extra'])
      return accepted
    }
    room.accept(user('first'))
    await room.step(()=>null)
    assert.deepEqual(room.state.queue.map(m=>m.id),accepted?[]:['m','extra'])
  })
}

test('接続確認前に本文を転送しない。切断後の購読で重複と他室を除く',{timeout:5000},async()=>{
  const received: Message[]=[]
  const notices:string[]=[]
  const room=make(async messages=>{
    received.push(...messages)
    if (received.length>=2) controller.abort()
    return ''
  })
  room.state.verified=false
  let challenge='',connections=0
  const controller=new AbortController()
  const dial=async(): Promise<MuseTransport>=>({
    vm:{id:'v'},close(){},async sendMessage(text){notices.push(text);return {messageId:'notice'+notices.length}},
    async subscribe({sessionId}){
      assert.equal(sessionId,'side')
      const n=++connections
      return {close(){},async *[Symbol.asyncIterator](){
        if (n===1){
          yield evt('message.user',{message_id:'old',text:'無関係'})
          yield evt('message.user',{message_id:'x',text:challenge})
        }
        yield evt('message.user',{message_id:'1',text:'原文'})
        yield evt('message.user',{message_id:'2',text:'他の部屋'},'elsewhere')
        if(n===2) yield evt('message.assistant',{message_id:'3',content:'Muse'})
        await sleep(50)
      }}
    }
  })
  await live({room,dial,signal:controller.signal,delay:5,log(line){
    if(line.includes('\n')) challenge=line.split('\n').at(-1)!
  }})
  assert.equal(connections,2)
  assert.equal(notices.length,1)
  assert.match(notices[0],/確認やお礼の往復は省きましょう/)
  assert.equal(room.needsRules(),false)
  assert.deepEqual(received.map(m=>m.text),['原文','Muse'])
})

test('既存の部屋ではルール更新時だけ案内し、再接続しても停止は維持する',{timeout:5000},async()=>{
  const controller=new AbortController()
  const room=make(async()=>{throw Error('unexpected ask')})
  Object.assign(room.state,{thread:'old',threadWrite:false,rulesVersion:0,musePaused:true,museCalls:[Date.now()]})
  let connections=0
  const sent:string[]=[]
  const dial=async(): Promise<MuseTransport>=>({
    vm:{id:'v'},close(){},
    async sendMessage(text){sent.push(text);return {messageId:'ack'+sent.length}},
    async subscribe(){return {close(){},async *[Symbol.asyncIterator](){
      connections++
      yield evt('message.assistant',{message_id:'m'+connections,text:'同意します。'})
      await sleep(40)
      if (connections===2) controller.abort()
    }}}
  })
  await live({room,dial,signal:controller.signal,delay:1,log(){}})
  assert.equal(sent.length,1)
  assert.equal(room.state.musePaused,true)
  assert.equal(room.state.museCalls?.length,1)
  assert.equal(room.needsRules(),false)
})

test('大きな delta 番号の後でも対象室の本人の確認だけを受け付ける',{timeout:3000},async()=>{
  const controller=new AbortController()
  const room=make(async()=>{throw Error('unexpected turn')})
  room.state.verified=false
  let challenge=''
  const logs: string[]=[]
  async function* body(){
    const row=(event: string,seq: number,id: string,text: string,session_id='side')=>JSON.stringify({
      type:'event',event,seq,payload:{message_id:id,text,session_id}
    })+'\n'
    const bytes=Buffer.from(row('delta.text_append',500,'a','秘密')+
      row('message.assistant',50,'a',challenge)+
      row('message.user',100,'b',challenge,'elsewhere')+
      row('message.user',1,'c','秘密')+
      row('message.user',2,'ok',challenge.replace(' ','　')))
    for(let i=0;i<bytes.length;i+=7) yield bytes.subarray(i,i+7)
  }
  const dial=async()=>({vm:{id:'v'},close(){},async sendMessage(){throw Error('unexpected send')},async subscribe(){throw Error('unexpected subscribe')},connection:{
    async open(path: string,args: {session_id: string}){
      assert.equal(path,'/chat/subscribe')
      assert.deepEqual(args,{session_id:'side'})
      return {status:200,close(){},body:body()}
    }
  }})
  await live({room,dial,signal:controller.signal,onVerified:()=>controller.abort(),log(line){
    if(line.includes('\n')) challenge=line.split('\n').at(-1)!
    logs.push(line)
  }})
  assert.equal(room.state.seen.at(-1),'ok')
  assert.ok(logs.some(line=>line.includes('発言を受信')))
  assert.ok(!logs.join('').includes('秘密'))
})

test('設定ファイルの作業ルートに部屋 ID ごとのフォルダを作る',()=>{
  const dir=mkdtempSync(join(tmpdir(),'pair-config-'))
  const path=join(dir,'config.json')
  writeFileSync(path,JSON.stringify({workspace:dir}))
  const workspace=loadConfig(path)!.workspace
  assert.equal(prepareRoom(workspace,'side-one').cwd,join(workspace,'side-one'))
  assert.equal(prepareRoom(workspace,'side-two').cwd,join(workspace,'side-two'))
  assert.throws(()=>prepareRoom(workspace,'../escape'),/ID/)
})

test('常駐の編集は明示的な true のみ許可し、作業ルート内の設定は拒否する',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'pair-write-')))
  const path=join(root,'config.json')
  for (const write of [undefined,false]) {
    writeFileSync(path,JSON.stringify({workspace:root,write}))
    assert.equal(loadConfig(path)?.write,false)
  }
  writeFileSync(path,JSON.stringify({workspace:root,write:'true'}))
  assert.throws(()=>loadConfig(path),/true または false/)
  writeFileSync(path,JSON.stringify({workspace:root,write:true}))
  assert.throws(()=>loadConfig(path),/作業ルートの外/)
  const alias=join(root,'alias')
  symlinkSync(root,alias,process.platform==='win32'?'junction':'dir')
  assert.throws(()=>loadConfig(join(alias,'config.json')),/作業ルートの外/)
})

test('通信の既定値はオフで、作業ルート内の設定からは有効にできない',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'pair-net-config-')))
  const path=join(root,'config.json')
  for (const network of [undefined,false]) {
    writeFileSync(path,JSON.stringify({workspace:root,network}))
    assert.equal(loadConfig(path)?.network,false)
  }
  writeFileSync(path,JSON.stringify({workspace:root,network:'true'}))
  assert.throws(()=>loadConfig(path),/true または false/)
  writeFileSync(path,JSON.stringify({workspace:root,network:true}))
  assert.throws(()=>loadConfig(path),/作業ルートの外/)
})

test('作業ルートの別名を解決し、ルート外を指す部屋のリンクは拒否する',()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'pair-root-')))
  const root=mkdtempSync(join(dir,'workspace-'))
  const alias=join(dir,'alias')
  const linkType=process.platform==='win32'?'junction':'dir'
  symlinkSync(root,alias,linkType)
  assert.equal(prepareRoom(alias,'side-one').cwd,join(root,'side-one'))
  symlinkSync(dir,join(root,'side-two'),linkType)
  assert.throws(()=>prepareRoom(alias,'side-two'),/直下/)
})

test('doctor 用の設定確認は未設定、存在しないルート、書き込み可能なルートを区別する',()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'pair-doctor-')))
  const path=join(dir,'config.json')
  assert.match(inspectConfig(path)[0],/なし/)
  writeFileSync(path,JSON.stringify({workspace:join(dir,'missing')}))
  assert.match(inspectConfig(path)[1],/存在しません/)
  writeFileSync(path,JSON.stringify({workspace:dir}))
  const output=inspectConfig(path).join('\n')
  assert.ok(output.includes(dir))
  assert.match(output,/書き込み可能/)
  assert.match(output,/読み取り専用/)
  assert.match(output,/通信 不可/)
})

test('参加投稿と /codex は現在の権限と作業フォルダを表示する',async()=>{
  for (const write of [true,false]) for (const network of [true,false]) {
    const room=make()
    room.state.cwd=tmpdir()
    Object.assign(room.codex,{write,network,initial:{model:'first'}})
    for (const cmd of ['/codex join','/codex']) {
      room.accept(user(cmd,cmd))
      await room.step(()=>({async sendMessage(body){
        assert.ok(body.startsWith('[Codex] '))
        assert.ok(body.includes('権限 '+(write?'編集可能':'読み取り専用')))
        assert.ok(body.includes('通信 '+(network?'可':'不可')))
        assert.ok(body.includes('作業フォルダ '+tmpdir()))
        return {messageId:'ack'+cmd}
      }}))
    }
  }
})

test('起動後のローカル参加コマンドで部屋を登録し、停止要求を受け付ける',{timeout:3000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pair-control-'))
  const controller=new AbortController()
  const ready=Promise.withResolvers<void>()
  const received:string[]=[]
  const server=serveJoin(dir,controller.signal,session=>{
    received.push(session)
    return prepareRoom(dir,session).cwd
  },()=>ready.resolve(),()=>controller.abort())
  try {
    await ready.promise
    assert.equal(await requestJoin(dir,'side-one'),join(realpathSync(dir),'side-one'))
    assert.equal(await requestJoin(dir,'side-two'),join(realpathSync(dir),'side-two'))
    assert.deepEqual(received,['side-one','side-two'])
    assert.match(await requestStop(dir),/停止/)
    await server
    assert.ok(controller.signal.aborted)
  } finally { controller.abort();await server }
})

test('待機中は発言を渡さず、join と leave で参加を切り替える',{timeout:3000},async()=>{
  const controller=new AbortController()
  const received: string[]=[]
  const sent: string[]=[]
  const room=make(async messages=>{received.push(...messages.map(m=>m.text));return ''})
  const dial=async(): Promise<MuseTransport>=>({
    vm:{id:'v'},close(){},
    async sendMessage(text){sent.push(text);return {messageId:'ack'+sent.length}},
    async subscribe(){return {close(){},async *[Symbol.asyncIterator](){
      for (const [i,text] of ['待機中','/codex join','参加中','/codex leave','離席中','/codex join','再参加'].entries()) {
        yield evt('message.user',{message_id:String(i),text})
        await sleep(25)
      }
      controller.abort()
    }}}
  })
  await live({room,dial,signal:controller.signal,waitForJoin:true,delay:1,log(){}})
  assert.deepEqual(received,['参加中','再参加'])
  assert.equal(sent.length,2)
  assert.ok(sent.every(text=>text.includes('Codex が参加しました')))
  assert.ok(sent.every(text=>text.includes('確認やお礼の往復は省きましょう')))
})

test('Macから呼び出した未確認の部屋は購読開始後に参加する',{timeout:3000},async()=>{
  const controller=new AbortController()
  const received:string[]=[]
  const sent:string[]=[]
  const room=make(async messages=>{received.push(...messages.map(m=>m.text));return ''})
  room.state.verified=false
  const dial=async(): Promise<MuseTransport>=>({
    vm:{id:'v'},close(){},
    async sendMessage(text){sent.push(text);return {messageId:'ack'+sent.length}},
    async subscribe(){return {close(){},async *[Symbol.asyncIterator](){
      await sleep(25)
      yield evt('message.user',{message_id:'u',text:'こんにちは'})
      await sleep(25)
      controller.abort()
    }}}
  })
  await live({room,dial,signal:controller.signal,waitForJoin:true,autoJoin:true,delay:1,log(){}})
  assert.equal(room.state.verified,true)
  assert.equal(room.state.vm,'v')
  assert.ok(sent[0].includes('Codex が参加しました'))
  assert.deepEqual(received,['こんにちは'])
})
