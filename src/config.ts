import { existsSync, readFileSync, realpathSync, statSync, mkdirSync } from 'node:fs'
import { isAbsolute, resolve, join, dirname, basename } from 'node:path'
import { createHash } from 'node:crypto'

export interface RoomConfig {
  session: string
  cwd: string
}

export interface BridgeConfig {
  workspace: string
}

export function validSession(session: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,255}$/.test(session) && !/^(main|default)$/i.test(session)
}

export function loadConfig(path: string): BridgeConfig | undefined {
  if (!existsSync(path)) return
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!raw || typeof raw !== 'object' || !('workspace' in raw) ||
      typeof raw.workspace !== 'string' || !isAbsolute(raw.workspace))
    throw new Error('設定ファイルの workspace に作業ルートの絶対パスを指定してください。')
  const workspace = realpathSync(resolve(raw.workspace))
  if (!statSync(workspace).isDirectory()) throw new Error('作業ルートを確認してください。')
  return {workspace}
}

export function prepareRoom(workspace: string, session: string): RoomConfig {
  if (!validSession(session)) throw new Error('既存のサイドチャット ID を確認してください。')
  // UUIDs are kept verbatim; encode characters that cannot be folder names on every platform.
  const encoded=encodeURIComponent(session)
  const name=encoded.length>240?'id-'+createHash('sha256').update(session).digest('hex'):encoded
  const path=join(workspace,name)
  mkdirSync(path,{recursive:true,mode:0o700})
  const cwd=realpathSync(path)
  if (dirname(cwd)!==workspace || basename(cwd)!==name || !statSync(cwd).isDirectory())
    throw new Error('作業ルート直下に部屋専用のフォルダを用意できません。')
  return {session,cwd}
}
