import type { Message, RoomState, CodexSession, ModelSelection } from './types.ts'

export function isCommand(m: Message) {
  return m.from==='user' && /^\/codex(?:\s|$)/i.test(m.text.trim())
}

export function isJoin(message: Message) {
  return message.from==='user' && /^\/codex\s+join$/i.test(message.text.trim())
}

const help = [
  '/codex  現在の設定',
  '/codex join  購読中の部屋で離席後に再参加（常駐モード）',
  '/codex leave  会話への参加を終了（常駐モード）',
  '/codex models  利用候補と強度',
  '/codex model <ID> [強度]',
  '/codex effort <強度>',
  '/codex reset  最初の設定に戻す'
].join('\n')

export async function command(s: RoomState, codex: CodexSession) {
  const text = s.queue[0].text.trim()
  const [,op='status',arg,level,extra] = text.split(/\s+/)
  if (extra || /[\r\n]/.test(text)) return help
  const access = '権限 '+(codex.write?'編集可能':'読み取り専用')+' / 通信 '+(codex.network?'可':'不可')+'\n作業フォルダ '+(s.cwd ?? '未設定')
  if (op==='join' && !arg) return 'Codex が参加しました。相談を始めましょう。\n'+access
  const current = s.selection ?? codex.initial
  if (!current) throw new Error('Codex の初期設定を取得できません。')
  const describe = (cfg: ModelSelection) => cfg.model+' / 推論強度 '+(cfg.effort ?? '既定')
  if ((op==='status'||op==='model') && !arg)
    return 'この部屋の設定　'+describe(current)+'\n'+access+'\n'+help
  if (!['model','effort','models','reset'].includes(op)) return help
  if (op==='effort' && (!arg || level) || ['models','reset'].includes(op) && arg) return help
  let models
  try { models = await codex.models() }
  catch { return 'モデル一覧を取得できません。設定は変更していません。' }
  if (op==='models') return models.map(m=>m.model+'　'+m.choices.join(' / ')).join('\n') || '利用候補がありません。'
  const target=op==='model'?arg:op==='reset'?(s.original??current).model:current.model
  const match=models.find(m=>m.model===target)
  if (!match) return '候補にないモデルです。/codex models で ID を確認してください。'
  const effort=(op==='effort'?arg:op==='reset'?s.original?.effort??current.effort:level) ?? match.effort
  if (effort === undefined || !match.choices.includes(effort))
    return 'このモデルで指定できる強度は '+match.choices.join(' / ')+' です。設定は変更していません。'
  s.original ??= {model:current.model,effort:current.effort??models.find(m=>m.model===current.model)?.effort}
  s.selection={model:match.model,effort}
  return '次のターンから '+describe(s.selection)+' を使います。'
}
