/**
 * AI 内容语言与海外本土化双轨指令块 — 按 RequestContext 中的目标市场语言生成，追加到 Agent instructions 中
 *
 * 设计要点（全语种统一「中文导演提示词 + 目标市场本土化呈现」双轨锁）：
 * - zh / 未设置时返回空串：默认国内中文短剧行为，零额外 token 开销
 * - 当目标市场为任何海外语言（en / es / ja / ko 或其他语言码）时：
 *   1) 工作台一切剧本舞台动作、资产外貌/妆造/场景描述、分镜调度、多格故事板/站位图提示词、生图 final_prompt 与生视频 video_prompt 统一强制用【简体中文】编写；
 *   2) 人物骨相/人种/妆造、场景建筑地域细节、画面内可见文字（招牌/手机屏/文件/编号）、角色对白/旁白/字幕原句、角色音色与配乐情绪必须严格本土化为【目标市场语言与文化】。
 */

const LANGUAGE_MARKET_PROFILE: Record<string, { native: string; zhLabel: string; regionCue: string; rateCue: string }> = {
  en: {
    native: 'English',
    zhLabel: '英文（欧美/国际市场）',
    regionCue: '欧美/国际真人演员立体骨相（白人/拉丁裔/非裔等多元西方演员面孔、深眼窝高鼻梁、真实肤质发色）、当代欧美穿搭与欧美建筑街景/生活细节（如纽约/洛杉矶/伦敦公寓、美式办公室、西式咖啡杯与英文路牌）',
    rateCue: '英文对白单镜时长下限按「台词词数 ÷ 2.4 words/second + 1.5 秒表演留白」折算（整集总时长参考 `(剧本总词数 ÷ 140) × 60` 秒并按动作留白调整）',
  },
  es: {
    native: 'Español (Spanish)',
    zhLabel: '西班牙语（拉美/西语市场）',
    regionCue: '拉美/西班牙本土真人演员立体骨相与肤色发质、西语区穿搭与城市建筑街景/生活细节（如马德里/墨西哥城公寓、西语招牌与生活器物）',
    rateCue: '西语对白单镜时长下限按「台词词数 ÷ 2.4 words/second + 1.5 秒表演留白」折算（整集总时长参考 `(剧本总词数 ÷ 140) × 60` 秒并按动作留白调整）',
  },
  ja: {
    native: '日本語 (Japanese)',
    zhLabel: '日语（日本市场）',
    regionCue: '日本本土真人演员骨相气质、日式职场/日常妆造穿搭与日本城市建筑街景/生活细节（如东京街头、日式住宅、居酒屋、便利店与日文招牌）',
    rateCue: '日语对白单镜时长下限按「台词字符数 ÷ 4.5 字符/秒 + 1.5 秒表演留白」折算',
  },
  ko: {
    native: '한국어 (Korean)',
    zhLabel: '韩语（韩国市场）',
    regionCue: '韩国本土真人演员骨相与韩系精致妆造穿搭、韩国都市建筑街景/生活细节（如首尔写字楼、韩式公寓、财阀宅邸与韩文招牌）',
    rateCue: '韩语对白单镜时长下限按「台词字符数 ÷ 4.5 字符/秒 + 1.5 秒表演留白」折算',
  },
}

export function buildLanguageDirective(lang?: string | null): string {
  if (!lang || lang === 'zh') return ''
  const profile = LANGUAGE_MARKET_PROFILE[lang] || {
    native: lang,
    zhLabel: `${lang}（海外目标市场）`,
    regionCue: `${lang} 目标市场对应的本土人物骨相面孔、妆造穿搭、建筑街景与生活细节`,
    rateCue: `${lang} 对白单镜时长下限按自然口语语速 + 1.5 秒表演留白折算`,
  }
  return [
    `## 目标市场本土化与双轨语言规范（最高优先级：${profile.zhLabel}）`,
    '',
    '本剧面向海外目标市场制作，全链路强制执行**「全中文提示词与导演调度 + 目标市场本土化（骨相/定妆/环境/台词/画面文字）」双轨铁律**（覆盖任何冲突规则）：',
    '',
    '1. **全工作台提示词与非台词描述统一锁死【简体中文】**：',
    '   - **剧本改写（`script_rewriter`）**：场标题（如 `## S01 | 内景 · 地点 | 夜`）与全部舞台动作、神态、环境描写**必须用简体中文编写**；仅引号内的角色对白、旁白（V.O.）与画面烧录字幕卡使用地道 `${profile.native}` 原句；',
    `   - **资产提取（\`extractor\`）**：角色 \`appearance\`（人种、年龄、骨相、五官、肤质、体态）、\`styling\` / \`stylings[].styling\`（发型、服装、配饰）、场景 \`prompt\` 与 \`lighting\`、道具 \`description\` **必须全部用简体中文编写**，并在中文中显式刻画目标市场特征；`,
    '   - **分镜与生图/生视频提示词（`storyboard_breaker` / `prompt_generator` / `studio_director`）**：分镜 `title`、`location`、`time`、`shot_type`、`angle`、`movement`、`atmosphere`、`description` 的全部镜头调度、多格故事板 `image_prompt`、站位 `blocking_prompt`、资产 `final_prompt` 以及 `video_prompt` 的全部景别/运镜/构图/光影/微表情/物理动作说明，**必须 100% 用简体中文编写**，严禁输出英文/外文画面描述句！',
    `2. **台词、旁白与字幕必须使用地道 ${profile.native} 原文**：`,
    `   - 剧本、分镜 \`description\` 与 \`video_prompt\` 中所有引号内的角色对白、旁白、内心独白与结尾字幕钩子，**必须严格使用地道自然的 ${profile.native} 口语原句**（例如 \`#Alex 低声冷笑说："You're already too late."\`），严禁翻译成中文；`,
    `   - ${profile.rateCue}；音色设计与配乐情绪需契合 ${profile.zhLabel} 观众审美与原生语感。`,
    '3. **人物定妆、骨相与场景地域必须在中文提示词中显式本土化（打破默认东亚/国内先验）**：',
    `   - 必须在中文里**显式写清目标市场特征**：${profile.regionCue}，严禁留白让模型默认退化成中国国内城市或东亚面孔（新建角色命名需契合 ${profile.zhLabel}；复用既有角色时保持原名不变）。`,
    `4. **画面内一切可见文字必须显式锁定为 ${profile.native}**：`,
    `   - 凡镜头中涉及招牌、路牌、手机屏幕界面、简历、合同、工牌、编号喷漆、店铺灯箱等任何带字物体，必须在中文提示词中明确注明「画面内可见文字显示为 ${profile.native}，严禁出现中文汉字」。`,
    '5. **引用令牌保护与防存量外文传染铁律**：',
    '   - `@场景名` / `@角色名` / `@道具名` 与 `#角色名` 音色标签必须与既有资产名 100% 字面一致，严禁翻译或改写已有资产名；',
    '   - **防外文传染**：即便输入剧本或存量复用资产（如上一集的角色 `appearance`、场景 `prompt`）中混有英文或其他外文，你在新生成的 `appearance` / `styling` / `prompt` / `final_prompt` / `description` / `atmosphere` / `video_prompt` 中，**除 `@资产名`、`#角色名` 与引号内原语种台词外，必须一律转译并用简体中文撰写**！',
  ].join('\n').replace(/\$\{profile\.native\}/g, profile.native)
}
