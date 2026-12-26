import { createConnection, createServer } from 'node:net'
import { existsSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { validSession } from './config.ts'

export function controlAddress(directory: string) {
  return process.platform==='win32'
    ? '\\\\.\\pipe\\muse-codex-'+createHash('sha256').update(directory).digest('hex').slice(0,24)
    : join(directory,'control.sock')
}

function errorText(error: unknown) {
  return String(error instanceof Error ? error.message : error).replace(/mgst_\S+/g,'[redacted]')
}

export async function serveJoin(directory: string, signal: AbortSignal, joinRoom: (session: string) => string, onReady=()=>{}, onStop?: () => void) {
  const address=controlAddress(directory)
  if (process.platform!=='win32' && existsSync(address)) {
    if (!lstatSync(address).isSocket()) throw new Error('制御ソケットのパスを確認してください。')
    unlinkSync(address) // the caller already holds the instance lock
  }
  const server=createServer(socket=>{
    socket.setEncoding('utf8')
    socket.setTimeout(5000,()=>socket.destroy())
    socket.on('error',()=>socket.destroy())
    let data=''
    socket.on('data',chunk=>{
      data+=chunk
      if (data.length>512) { socket.destroy();return }
      if (!data.includes('\n')) return
      socket.removeAllListeners('data')
      const session=data.split('\n')[0].trim()
      try {
        if (session==='!stop' && onStop) {
          socket.end(JSON.stringify({ok:true,message:'常駐ブリッジに停止を要求しました。'})+'\n',onStop)
          return
        }
        if (!validSession(session)) throw new Error('部屋 ID が不正です。')
        socket.end(JSON.stringify({ok:true,message:joinRoom(session)})+'\n')
      } catch (error) {
        socket.end(JSON.stringify({ok:false,message:errorText(error)})+'\n')
      }
    })
  })
  await new Promise<void>((done,reject)=>{
    server.once('error',reject)
    server.listen(address,done)
  })
  onReady()
  try {
    if (!signal.aborted) await new Promise<void>(done=>signal.addEventListener('abort',()=>done(),{once:true}))
  } finally {
    await new Promise<void>(done=>server.close(()=>done()))
  }
}

export async function requestJoin(directory: string, session: string) {
  if (!validSession(session)) throw new Error('既存のサイドチャット ID を指定してください。')
  return request(directory,session)
}

export async function requestStop(directory: string) {
  return request(directory,'!stop')
}

function request(directory: string, command: string) {
  return new Promise<string>((done,reject)=>{
    const socket=createConnection(controlAddress(directory))
    socket.setEncoding('utf8')
    socket.setTimeout(5000,()=>socket.destroy(new Error('ブリッジの応答がタイムアウトしました。')))
    socket.once('connect',()=>socket.write(command+'\n'))
    socket.once('error',(error: NodeJS.ErrnoException)=>{
      if (error.code==='ENOENT' || error.code==='ECONNREFUSED')
        reject(new Error('常駐ブリッジに接続できません。起動状態を確認してください。'))
      else reject(error)
    })
    let data=''
    socket.on('data',chunk=>{
      data+=chunk
      if (data.length>4096) socket.destroy(new Error('ブリッジの応答が不正です。'))
    })
    socket.once('end',()=>{
      try {
        const result=JSON.parse(data)
        if (result.ok!==true || typeof result.message!=='string') throw new Error(errorText(result.message))
        done(result.message)
      } catch (error) { reject(error) }
    })
  })
}
