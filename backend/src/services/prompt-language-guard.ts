/**
 * 全语种双轨提示词硬守卫（防存量外文资产把新提示词带偏为纯英文/外文）
 *
 * 规则：
 * - 无论剧目语言是 zh / en / es / ja / ko，一切提示词与画面描述的**非台词导演调度部分**必须用简体中文编写；
 * - 合法保留的外文内容会自动剥离，绝不误伤：
 *   1) 引号内的台词、旁白、内心独白与字幕卡原文（"..."、“...”、「...」、'...'）
 *   2) `@资产名` 与 `#角色名` 引用令牌（含多词英文资产名，如 `@AEGIS-07 Cockpit Interior`）
 *   3) 时间轴标记 `[0s-4.5s]` 与影视技术专有名词（ARRI/Alexa/Cooke/ReelShort/35mm/PBR/OTS 等）
 * - 短桩文本（剥离后有效拉丁词 < 14 个）直接放行，避免影响单元测试与极短标签。
 */

const TECH_TOKEN_RE = /\b(?:ARRI|Alexa|Mini|LF|Cooke|ReelShort|DramaBox|Unreal|Engine|Pixar|PBR|CGI|OTS|ECU|MCU|POV|BGM|SFX|LED|HUD|AI|UI|VO|VHS|HDR|DOF|FPS|MP4|JSON|English|Spanish|Japanese|Korean|Español|Storyboard|Blocking|PrevTail|ClayRender|HappyWan|Seedance|MiniMax|Wan|Noir|Ghibli|Webtoon)\b/gi

function stripAllowedForeignSegments(raw: string, knownAssetNames?: string[]): string {
  let text = String(raw || '')
  if (!text) return ''

  // 1. 剥离已知多词资产名（含 @/# 前缀与纯名）
  if (knownAssetNames?.length) {
    const sorted = [...new Set(knownAssetNames.map(s => String(s || '').trim()).filter(Boolean))]
      .sort((a, b) => b.length - a.length)
    for (const name of sorted) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      text = text.replace(new RegExp(`[@#]?${escaped}`, 'gi'), ' ')
    }
  }

  // 2. 剥离引号内台词/旁白/画面文字原文（双引号、中文引号、弯引号、长单引号）
  text = text
    .replace(/"[^"\n]{1,400}"/g, ' ')
    .replace(/“[^”\n]{1,400}”/g, ' ')
    .replace(/「[^」\n]{1,400}」/g, ' ')
    .replace(/『[^』\n]{1,400}』/g, ' ')
    .replace(/(?<=[:：]\s*)'[^'\n]{2,400}'/g, ' ')

  // 3. 剥离 URL、时间轴标签、@/# 令牌（含 @Video1 / @Image1）与常见影视技术缩写
  text = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[\s*\d+(?:\.\d+)?\s*s?\s*[-–—~]\s*\d+(?:\.\d+)?\s*s?\s*\]/gi, ' ')
    .replace(/@?(?:Video|Image)\d+/gi, ' ')
    .replace(/[@#][A-Za-z0-9_.\-"']+(?:[ \t]+[A-Z0-9][A-Za-z0-9_.\-"']*){0,4}/g, ' ')
    .replace(/\b\d+(?:\.\d+)?(?:mm|fps|sec|px|k|p)\b/gi, ' ')
    .replace(TECH_TOKEN_RE, ' ')

  return text
}

/**
 * 校验非台词导演/画面描述文本是否符合「简体中文撰写」铁律。
 * 合规返回 null；违规（明显写成了大段英文/外文描述）返回明确的中文拦截提示。
 */
export function validateChineseDirectorialText(
  text: string | null | undefined,
  fieldLabel: string,
  knownAssetNames?: string[],
): string | null {
  const clean = String(text || '').trim()
  if (!clean) return null

  const stripped = stripAllowedForeignSegments(clean, knownAssetNames)
  const cjkCount = (stripped.match(/[\u4e00-\u9fff]/g) || []).length
  const latinWords = stripped.match(/[A-Za-z]{3,}/g) || []
  const latinWordCount = latinWords.length

  // 仅当剥离台词与资产名后仍存在显著大段拉丁文（>=14 词）且中文字符严重不足时拦截
  if (latinWordCount >= 14 && cjkCount < Math.max(6, Math.floor(latinWordCount * 0.25))) {
    return `违反工作台双轨语言铁律：${fieldLabel}中的景别、运镜、人物外貌骨相定妆、环境光影与动作描写必须使用【简体中文】编写（仅引号内的角色台词/旁白、画面内可见文字说明，以及 @资产名 / #角色名 保持原语种）。请立即将非台词描述改写为简体中文后重新调用保存工具！`
  }

  return null
}

/** 校验不通过直接抛出 Error，供 Mastra 保存工具在当前轮打回重写 */
export function assertChineseDirectorialText(
  text: string | null | undefined,
  fieldLabel: string,
  knownAssetNames?: string[],
): void {
  const err = validateChineseDirectorialText(text, fieldLabel, knownAssetNames)
  if (err) throw new Error(err)
}
