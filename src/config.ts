import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync, mkdirSync } from 'node:fs'
import { isAbsolute, resolve, join, dirname, basename, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

export interface RoomConfig {
  session: string
  cwd: string
}

export interface BridgeConfig {
  workspace: string
  write: boolean
  network: boolean
}

export function contains(root: string, path: string) {
  const child=relative(root,path)
  return child==='' || (child!=='..' && !child.startsWith('..'+sep) && !isAbsolute(child))
}

function checkPermissionConfig(path: string, workspace: string) {
  const file=realpathSync(path)
  const location=join(realpathSync(dirname(path)),basename(path))
  if (contains(workspace,file) || contains(workspace,location))
    throw new Error('編集や通信を許可する設定ファイルは作業ルートの外に置いてください。')
  if (statSync(file).nlink>1)
    throw new Error('編集や通信を許可する設定ファイルにハードリンクは使えません。')
  // Codex workspace-write also allows writes to temporary directories.
  if (process.platform==='darwin' && [tmpdir(),'/tmp'].some(root=>contains(realpathSync(root),file)))
    throw new Error('編集や通信を許可する設定ファイルは一時フォルダの外に置いてください。')
}

export function validSession(session: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,255}$/.test(session) && !/^(main|default)$/i.test(session)
}

export function loadConfig(path: string, cliWrite=false): BridgeConfig | undefined {
  if (!existsSync(path)) return
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!raw || typeof raw !== 'object' || !('workspace' in raw) ||
      typeof raw.workspace !== 'string' || !isAbsolute(raw.workspace))
    throw new Error('設定ファイルの workspace に作業ルートの絶対パスを指定してください。')
  if ('write' in raw && typeof raw.write!=='boolean')
    throw new Error('設定ファイルの write には true または false を指定してください。')
  const write='write' in raw && raw.write===true
  if ('network' in raw && typeof raw.network!=='boolean')
    throw new Error('設定ファイルの network には true または false を指定してください。')
  const network='network' in raw && raw.network===true
  const workspace = realpathSync(resolve(raw.workspace))
  if (!statSync(workspace).isDirectory()) throw new Error('作業ルートを確認してください。')
  if (write || cliWrite || network) checkPermissionConfig(path,workspace)
  return {workspace,write,network}
}

export function prepareRoom(workspace: string, session: string): RoomConfig {
  if (!validSession(session)) throw new Error('既存のサイドチャット ID を確認してください。')
  const root=realpathSync(workspace)
  // UUIDs are kept verbatim; encode characters that cannot be folder names on every platform.
  const encoded=encodeURIComponent(session)
  const name=encoded.length>240?'id-'+createHash('sha256').update(session).digest('hex'):encoded
  const path=join(root,name)
  mkdirSync(path,{recursive:true,mode:0o700})
  const cwd=realpathSync(path)
  if (dirname(cwd)!==root || basename(cwd)!==name || !statSync(cwd).isDirectory())
    throw new Error('作業ルート直下に部屋専用のフォルダを用意できません。')
  return {session,cwd}
}

export function inspectConfig(path: string) {
  if (!existsSync(path)) return ['設定ファイル なし '+path, '作業ルート 未設定（手動起動）']
  const lines=['設定ファイル あり '+path]
  let workspace: string
  try {
    const config=loadConfig(path)!
    workspace=config.workspace
    lines.push('Codex の常駐設定 '+(config.write?'編集可能（全室）':'読み取り専用')+' / 通信 '+(config.network?'可':'不可'))
  } catch (error) {
    const cause=error as NodeJS.ErrnoException
    const reason=cause.code==='ENOENT'?cause.path+' が存在しません':cause instanceof SyntaxError?'JSONの形式が不正です':cause.message
    return [...lines,'作業ルート 確認失敗 '+reason]
  }
  try {
    accessSync(workspace,constants.W_OK | constants.X_OK)
    return [...lines,'作業ルート '+workspace+' / 存在あり・書き込み可能']
  } catch {
    return [...lines,'作業ルート '+workspace+' / 存在あり・書き込み不可']
  }
}
