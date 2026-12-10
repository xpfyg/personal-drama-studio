/**
 * AI 内容语言与海外本土化双轨指令块 — 按 RequestContext 中的目标市场语言生成，追加到 Agent instructions 末尾
 *
 * 设计要点（中文提示词 + 目标市场本土化双轨模式）：
 * - zh / 未设置时返回空串：默认国内中文短剧行为，零额外 token 开销
 * - 当目标市场为海外语言（en / es / ja / ko）时：
 *   1) 工作台生图提示词、生视频提示词、分镜运镜/光影/动作指令统一用【简体中文】编写（国产主力视频/生图模型中文遵循度极高，且方便中文导演团队审校改词）；
 *   2) 角色人种与妆造、场景建筑地域细节、画面内文字（招牌/手机屏/文件）、台词原句/旁白/字幕、角色音色与配乐情绪必须严格本土化为【目标市场语言与文化】。
 */

const LANGUAGE_MARKET_PROFILE: Record<string, { native: string; zhLabel: string; regionCue: string }> = {
  en: {
    native: 'English',
    zhLabel: '英文（欧美/国际市场）',
    regionCue: '欧美/国际都市人物面孔与穿搭、欧美建筑街景与生活细节（如纽约/洛杉矶/伦敦公寓、美式办公室、西式咖啡杯与路牌）',
  },
  es: {
    native: 'Español (Spanish)',
    zhLabel: '西班牙语（拉美/西语市场）',
    regionCue: '拉美/西班牙本土人物面孔与穿搭、西语地区建筑街景与生活细节',
  },
  ja: {
    native: '日本語 (Japanese)',
    zhLabel: '日语（日本市场）',
    regionCue: '日本本土人物面孔与日常/职场穿搭、日本城市建筑街景与生活细节（如东京街头、日式住宅、日文招牌与便利店）',
  },
  ko: {
    native: '한국어 (Korean)',
    zhLabel: '韩语（韩国市场）',
    regionCue: '韩国本土人物面孔与韩系妆造穿搭、韩国都市建筑街景与生活细节（如首尔写字楼、韩式公寓、韩文招牌）',
  },
}

export function buildLanguageDirective(lang?: string | null): string {
  if (!lang || lang === 'zh') return ''
  const profile = LANGUAGE_MARKET_PROFILE[lang] || {
    native: lang,
    zhLabel: lang,
    regionCue: `${lang} 目标市场对应的本土人物面孔、穿搭、建筑街景与生活细节`,
  }
  return [
    `## 目标市场本土化与双轨语言规范（最高优先级：${profile.zhLabel}）`,
    '',
    '本剧面向海外目标市场制作，采用**「中文导演提示词 + 目标市场本土化呈现」双轨规范**（覆盖前述任何“全部用外语输出”或冲突规则）：',
    '',
    '1. **工作台提示词与导演指令统一使用简体中文**：',
    '   - 角色/造型卡/场景/道具的生图提示词（`final_prompt` / `prompt`）、分镜画面与动作描写（`description` 的镜头调度部分）、氛围（`atmosphere`）、多格故事板提示词（`image_prompt`）与视频提示词（`video_prompt`）中的**景别、运镜、光影、构图、微表情与物理动作说明，全部用简体中文编写**，便于创作者直接审阅与精修，并发挥视频模型的高精度中文指令遵循能力。',
    `2. **台词、旁白与字幕必须使用地道 ${profile.native} 原文**：`,
    `   - 剧本、分镜 \`description\` 与 \`video_prompt\` 中所有引号内的角色对白、旁白、内心独白与结尾字幕钩子，**必须严格使用地道自然的 ${profile.native} 口语原句**（例如 \`#Alex 低声冷笑说："You're already too late."\`），严禁翻译成中文；`,
    `   - 音色设计与配乐情绪需契合 ${profile.zhLabel} 观众审美与原生语感。`,
    '3. **人物定妆与场景地域必须显式本土化（打破默认东亚/国内先验）**：',
    `   - 角色命名、人物外貌（\`appearance\`）、妆造（\`styling\`）与场景/道具设定，必须用中文**显式写清目标市场特征**：${profile.regionCue}，严禁留白让模型默认退化成中国国内城市或东亚面孔。`,
    `4. **画面内一切可见文字必须显式锁定为 ${profile.native}**：`,
    `   - 凡镜头中涉及招牌、路牌、手机屏幕界面、简历、合同、工牌、店铺灯箱等任何带字物体，必须在提示词中明确注明「画面内文字显示为 ${profile.native}，严禁出现中文汉字」。`,
    '5. **引用令牌与画风前缀保护**：',
    '   - `@场景名` / `@角色名` / `@道具名` 与 `#角色名` 音色标签必须与既有资产名 100% 字面一致，严禁翻译或改写已有资产名；',
    '   - 系统自动注入的英文视觉画风前缀保持原样，不要翻译或重复拼接。',
  ].join('\n')
}
