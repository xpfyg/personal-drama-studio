/**
 * 情绪标签配乐库与真实 AI 音乐生成服务（无本地程序化合成兜底）
 * - 自动清理历史上由本地和弦合成器生成的 `source = 'builtin'` 占位曲目
 * - 支持用户上传自定义 BGM 并打标签入库
 * - 音乐生成严格调用「设置 → AI 服务 → 音乐生成 (music)」配置的真实模型：
 *   火山方舟 Seed Audio 1.5（volcengine）、MiniMax Music（minimax）、Suno 中转（suno）、OpenAI 音频端点（openai）
 *   未配置或调用失败时直接抛出明确错误，绝不用本地合成器伪造
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { desc, eq } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { getBundledCuratedDurationSec, resolveBundledCuratedMediaFile } from './curated-media-bundle.js'
import { now } from '../utils/response.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { AUDIO_MAX_BYTES, AudioUploadError, saveAudioUpload } from '../utils/audio-upload.js'
import { getActiveConfig, getConfigById, type AIConfig } from './ai.js'
import { joinProviderUrl } from './adapters/url.js'
import { runVolcengineArkAudioTask } from './volcengine-ark-audio.js'
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'

const VALID_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac'])

export const MOOD_PRESETS: Record<string, { titlePrefix: string; tags: string; defaultBpm: number }> = {
  warm_healing: { titlePrefix: '温情微光', tags: '温情,治愈,甜宠,病房,日常,希望,钢琴', defaultBpm: 76 },
  conflict_tension: { titlePrefix: '压迫冲突', tags: '冲突,对抗,对峙,威胁,暴力,紧迫,反派,打斗', defaultBpm: 112 },
  dark_suspense: { titlePrefix: '霓虹暗夜', tags: '悬疑,暗夜,黑化,小丑,雨夜,面具,觉醒,阴谋', defaultBpm: 84 },
  sad_destiny: { titlePrefix: '灰烬宿命', tags: '悲伤,虐心,落魄,回忆,告别,孤独,雨夜', defaultBpm: 68 },
  quirky_irony: { titlePrefix: '荒诞假面', tags: '荒诞,搞笑,吃瓜,讽刺,魔术,小丑,圆舞曲,诡异', defaultBpm: 98 },
  climax_epic: { titlePrefix: '终幕审判', tags: '高潮,反转,高燃,逆袭,打脸,决战,追逐,爆发', defaultBpm: 124 },
}

export interface CuratedBgmSeed {
  slug: string
  title: string
  mood: keyof typeof MOOD_PRESETS
  bpm: number
  tags: string
  url: string
  attribution: string
}

/** 抖音/汽水短剧高频同款公版纯音乐精选曲库（18 首覆盖 6 大核心情绪 × 3 种细分场景） */
export const CURATED_SHORT_DRAMA_BGMS: CuratedBgmSeed[] = [
  // warm_healing（温情治愈 / 甜宠心动）
  {
    slug: 'touching-moments-higher',
    title: '温柔微光 · 治愈钢琴 (Touching Moments)',
    mood: 'warm_healing',
    bpm: 74,
    tags: '温情,治愈,钢琴,轻柔,温暖,病房,亲情,希望,和解,感动,酸涩暖意,gentle,piano,warm,healing,tender',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Touching%20Moments%20Two%20-%20Higher.mp3',
    attribution: 'Kevin MacLeod - Touching Moments Two - Higher (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'carefree-sweet',
    title: '甜宠心动 · 阳光轻快 (Carefree)',
    mood: 'warm_healing',
    bpm: 104,
    tags: '甜宠,心动,恋爱,阳光,轻快,吉他,尤克里里,日常,撒糖,俏皮,童趣,微笑,sweet,romance,bright,upbeat,cute',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Carefree.mp3',
    attribution: 'Kevin MacLeod - Carefree (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'apero-hour-romance',
    title: '微风暖午 · 浪漫邂逅 (Apero Hour)',
    mood: 'warm_healing',
    bpm: 88,
    tags: '暧昧,浪漫,重逢,午后,爵士,轻松,都市,告白,约会,温暖,romantic,cozy,lounge,city,love',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Apero%20Hour.mp3',
    attribution: 'Kevin MacLeod - Apero Hour (CC BY 4.0, Short Drama Popular BGM)',
  },
  // conflict_tension（冲突压迫 / 豪门对峙）
  {
    slug: 'volatile-reaction',
    title: '剑拔弩张 · 紧迫引爆 (Volatile Reaction)',
    mood: 'conflict_tension',
    bpm: 128,
    tags: '冲突,压迫,紧迫,鼓点,紧绷弦乐,对抗,危机,倒计时,争吵,威慑,保安,清场,拆迁,暴力,tension,urgent,drums,strings,confrontation',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Volatile%20Reaction.mp3',
    attribution: 'Kevin MacLeod - Volatile Reaction (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'hitman-standoff',
    title: '豪门对峙 · 冷峻博弈 (Hitman)',
    mood: 'conflict_tension',
    bpm: 110,
    tags: '对峙,博弈,商战,豪门,羞辱,嘲讽,冷笑,反派,压制,强势,谈判,打斗,威压,standoff,power,cold,thriller,boss',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Hitman.mp3',
    attribution: 'Kevin MacLeod - Hitman (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'impact-moderato',
    title: '风暴前夕 · 低频威压 (Impact Moderato)',
    mood: 'conflict_tension',
    bpm: 96,
    tags: '低频,低沉大提琴,屈辱,蓄力,隐忍,逼迫,讨债,面试,泼水,碾碎,踩碎,凝滞,克制压迫,heavy,low,pressure,ominous',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Impact%20Moderato.mp3',
    attribution: 'Kevin MacLeod - Impact Moderato (CC BY 4.0, Short Drama Popular BGM)',
  },
  // dark_suspense（悬疑反转 / 暗夜黑化）
  {
    slug: 'oppressive-gloom',
    title: '暗夜迷雾 · 压抑弦乐 (Oppressive Gloom)',
    mood: 'dark_suspense',
    bpm: 76,
    tags: '悬疑,压抑,低沉,弦乐,大提琴,暴雨,雨夜,暗夜,不祥,阴郁,走廊,冷峻,dark,cello,strings,gloom,rain,noir',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Oppressive%20Gloom.mp3',
    attribution: 'Kevin MacLeod - Oppressive Gloom (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'come-play-with-me',
    title: '致命悬念 · 诡谲八音盒 (Come Play with Me)',
    mood: 'dark_suspense',
    bpm: 84,
    tags: '黑化,觉醒,面具,小丑,地下室,秘密,诡异,八音盒,惊悚,心理,反转,复仇,eerie,creepy,mask,awakening,revenge,twist',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Come%20Play%20with%20Me.mp3',
    attribution: 'Kevin MacLeod - Come Play with Me (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'dark-walk',
    title: '抽丝剥茧 · 暗流追踪 (Dark Walk)',
    mood: 'dark_suspense',
    bpm: 92,
    tags: '调查,追踪,阴谋,霓虹,潜行,试探,交易,都市夜色,悬念,低频嗡鸣,脉冲,mystery,neon,stealth,pulse,suspense',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Dark%20Walk.mp3',
    attribution: 'Kevin MacLeod - Dark Walk (CC BY 4.0, Short Drama Popular BGM)',
  },
  // sad_destiny（虐心哭戏 / 破产宿命）
  {
    slug: 'heartbreaking-piano',
    title: '破碎心弦 · 虐心催泪 (Heartbreaking)',
    mood: 'sad_destiny',
    bpm: 66,
    tags: '虐心,悲伤,催泪,哭戏,流泪,心碎,钢琴,委屈,分手,背叛,拉黑,绝望,诀别,heartbreak,tears,crying,sad,tragic',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Heartbreaking.mp3',
    attribution: 'Kevin MacLeod - Heartbreaking (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'evening-fall-piano',
    title: '夜雨独白 · 酸楚钢琴 (Evening Fall Piano)',
    mood: 'sad_destiny',
    bpm: 64,
    tags: '孤独,单音钢琴,酸楚,克制,落魄,破产,欠债,失业,桥洞,深夜,雨声,回忆,不甘,疲惫,lonely,solo piano,melancholy,rain,regret',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Evening%20Fall%20-%20Piano.mp3',
    attribution: 'Kevin MacLeod - Evening Fall - Piano (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'sad-trio-strings',
    title: '宿命余烬 · 悲情弦乐 (Sad Trio)',
    mood: 'sad_destiny',
    bpm: 68,
    tags: '宿命,弦乐,大提琴,提琴,苍凉,离别,告别,病倒,沉重,灰烬,凄凉,悲剧,cello,violin,destiny,grief,farewell',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Sad%20Trio.mp3',
    attribution: 'Kevin MacLeod - Sad Trio (CC BY 4.0, Short Drama Popular BGM)',
  },
  // quirky_irony（荒诞反讽 / 搞笑吃瓜）
  {
    slug: 'scheming-weasel',
    title: '吃瓜整活 · 狡黠密谋 (Scheming Weasel)',
    mood: 'quirky_irony',
    bpm: 132,
    tags: '搞笑,吃瓜,滑稽,整活,算计,偷听,八卦,势利,亲戚,讽刺,快节奏,quirky,comedy,sneaky,gossip,irony',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Scheming%20Weasel%20faster.mp3',
    attribution: 'Kevin MacLeod - Scheming Weasel (faster version) (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'sneaky-snitch',
    title: '荒诞潜行 · 尴尬乌龙 (Sneaky Snitch)',
    mood: 'quirky_irony',
    bpm: 116,
    tags: '荒诞,乌龙,尴尬,拨弦,小丑,魔术,圆舞曲,反讽,黑色幽默,相亲,鬼祟,pizzicato,awkward,funny,mischief,clown',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Sneaky%20Snitch.mp3',
    attribution: 'Kevin MacLeod - Sneaky Snitch (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'fluffing-a-duck',
    title: '滑稽小剧场 · 呆萌反差 (Fluffing a Duck)',
    mood: 'quirky_irony',
    bpm: 108,
    tags: '幽默,呆萌,反差,喜剧,大管,日常搞笑,调侃,无语,荒唐,humorous,silly,bassoon,lighthearted',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Fluffing%20a%20Duck.mp3',
    attribution: 'Kevin MacLeod - Fluffing a Duck (CC BY 4.0, Short Drama Popular BGM)',
  },
  // climax_epic（高燃打脸 / 战神逆袭）
  {
    slug: 'five-armies-epic',
    title: '王者归来 · 史诗决战 (Five Armies)',
    mood: 'climax_epic',
    bpm: 136,
    tags: '高燃,决战,战神,王者,史诗,交响,爆发,大佬出场,亮明身份,霸气,巅峰,千军万马,epic,orchestral,battle,climax,sovereign',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Five%20Armies.mp3',
    attribution: 'Kevin MacLeod - Five Armies (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'crusade-comeback',
    title: '绝地翻盘 · 逆袭冲锋 (Crusade)',
    mood: 'climax_epic',
    bpm: 128,
    tags: '逆袭,打脸,反击,翻盘,高潮,反转,电子交响,重低音,追逐,逃,夺回,爽点,revenge,comeback,industrial,action,chase',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Crusade%20-%20Heavy%20Industry.mp3',
    attribution: 'Kevin MacLeod - Crusade - Heavy Industry (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'hero-down-finale',
    title: '终幕审判 · 宿命高潮 (Hero Down)',
    mood: 'climax_epic',
    bpm: 118,
    tags: '终幕,审判,悲壮高燃,觉醒爆发,揭晓真相,震撼,宏大,重生,正面对决,枪,炸,dramatic,finale,judgment,heroic,revelation',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Hero%20Down.mp3',
    attribution: 'Kevin MacLeod - Hero Down (CC BY 4.0, Short Drama Popular BGM)',
  },
  // ==================== 扩充精选曲库（+42 首，6 大情绪各补齐至 10 首） ====================
  // warm_healing (+7 -> 10)
  {
    slug: 'life-of-riley',
    title: '青春撒糖 · 活力尤克里里 (Life of Riley)',
    mood: 'warm_healing',
    bpm: 102,
    tags: '甜宠,青春,校园,尤克里里,吉他,阳光,轻快,恋爱,日常,活力,bright,ukulele,sweet,youth',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Life%20of%20Riley.mp3',
    attribution: 'Kevin MacLeod - Life of Riley (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'wallpaper-upbeat',
    title: '都市晨光 · 轻快律动 (Wallpaper)',
    mood: 'warm_healing',
    bpm: 92,
    tags: '都市,职场,开工,轻快,积极,合成器,吉他,日常,清爽,upbeat,city,fresh,positive',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Wallpaper.mp3',
    attribution: 'Kevin MacLeod - Wallpaper (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'bossa-antigua',
    title: '外滩微醺 · 浪漫波萨诺瓦 (Bossa Antigua)',
    mood: 'warm_healing',
    bpm: 70,
    tags: '西餐厅,外滩,约会,暧昧,波萨诺瓦,木吉他,高级感,优雅,浪漫,bossa,guitar,dinner,date,elegant',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Bossa%20Antigua.mp3',
    attribution: 'Kevin MacLeod - Bossa Antigua (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'jazz-brunch',
    title: '小资午后 · 慵懒电钢爵士 (Jazz Brunch)',
    mood: 'warm_healing',
    bpm: 100,
    tags: '咖啡馆,爵士,电钢琴,轻松,小资,自信,日常对话,惬意,都市男女,jazz,cafe,lounge,electric piano',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Jazz%20Brunch.mp3',
    attribution: 'Kevin MacLeod - Jazz Brunch (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'dreamer-piano',
    title: '逆风微光 · 励志治愈钢琴 (Dreamer)',
    mood: 'warm_healing',
    bpm: 100,
    tags: '励志,奋斗,重振旗鼓,重生,希望,治愈钢琴,轻鼓点,成长,温暖坚定,dreamer,inspiring,piano,growth,hope',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Dreamer.mp3',
    attribution: 'Kevin MacLeod - Dreamer (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'guzheng-city',
    title: '古韵风华 · 古筝流芳 (Guzheng City)',
    mood: 'warm_healing',
    bpm: 104,
    tags: '古风,古装,古筝,国风,茶馆,雅致,东方,宫廷日常,温婉,guzheng,chinese,ancient,oriental',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Guzheng%20City.mp3',
    attribution: 'Kevin MacLeod - Guzheng City (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'senbazuru-zen',
    title: '古寺禅心 · 琴箫点化 (Senbazuru)',
    mood: 'warm_healing',
    bpm: 48,
    tags: '禅意,和尚,点化,开悟,古寺,琴箫,大提琴,宁静,放下,释怀,古风治愈,zen,monk,flute,koto,calm,awakening',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Senbazuru.mp3',
    attribution: 'Kevin MacLeod - Senbazuru (CC BY 4.0, Short Drama Popular BGM)',
  },
  // conflict_tension (+7 -> 10)
  {
    slug: 'the-complex',
    title: '商战危机 · 高压合成脉冲 (The Complex)',
    mood: 'conflict_tension',
    bpm: 104,
    tags: '商战,危机,科技对峙,董事会,夺权,电子脉冲,紧迫,高压,强势,corporate,crisis,synth,driving,intense',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/The%20Complex.mp3',
    attribution: 'Kevin MacLeod - The Complex (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'prelude-and-action',
    title: '一触即发 · 急促弦乐追逼 (Prelude and Action)',
    mood: 'conflict_tension',
    bpm: 132,
    tags: '急促,弦乐,鼓点,抓捕,闯入,捉奸,对质,撕破脸,冲突爆发,action,strings,urgent,confrontation',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Prelude%20and%20Action.mp3',
    attribution: 'Kevin MacLeod - Prelude and Action (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'movement-proposition',
    title: '强权压境 · 铜管重鼓威慑 (Movement Proposition)',
    mood: 'conflict_tension',
    bpm: 126,
    tags: '强权,保镖,围堵,豪门威压,铜管,重鼓,逼宫,步步紧逼,嚣张,brass,heavy,aggressive,boss,intimidation',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Movement%20Proposition.mp3',
    attribution: 'Kevin MacLeod - Movement Proposition (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'dangerous-chase',
    title: '险象环生 · 窒息倒计时 (Dangerous)',
    mood: 'conflict_tension',
    bpm: 146,
    tags: '危险,倒计时,绑架,胁迫,逃亡,急促弦乐,惊险,千钧一发,dangerous,countdown,thriller,fast',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Dangerous.mp3',
    attribution: 'Kevin MacLeod - Dangerous (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'industrial-cinematic',
    title: '冷酷裁决 · 工业重拍压迫 (Industrial Cinematic)',
    mood: 'conflict_tension',
    bpm: 110,
    tags: '工业风,冷酷,裁员,划扣债务,审讯,机械压迫,冰冷现实,冷血,industrial,cold,mechanical,tension',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Industrial%20Cinematic.mp3',
    attribution: 'Kevin MacLeod - Industrial Cinematic (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'malicious-conflict',
    title: '恶毒发难 · 疾速弦乐交锋 (Malicious)',
    mood: 'conflict_tension',
    bpm: 140,
    tags: '恶毒配角,发难,陷害,泼脏水,激烈争吵,撕逼,宫斗交锋,快节奏弦乐,malicious,scheming,quarrel,fierce',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Malicious.mp3',
    attribution: 'Kevin MacLeod - Malicious (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'basic-implosion',
    title: '街头霸气 · 暗黑重低音卡点 (Basic Implosion)',
    mood: 'conflict_tension',
    bpm: 95,
    tags: '重低音,街头,HipHop,Trap,大佬出场,冷脸压制,霸气卡点,拽,不屑,hiphop,trap,bass,swagger,dark',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Basic%20Implosion.mp3',
    attribution: 'Kevin MacLeod - Basic Implosion (CC BY 4.0, Short Drama Popular BGM)',
  },
  // dark_suspense (+7 -> 10)
  {
    slug: 'echoes-of-time',
    title: '深渊回响 · 寒意暗黑氛围 (Echoes of Time)',
    mood: 'dark_suspense',
    bpm: 60,
    tags: '深渊,寒意,空灵暗黑,秘密揭开前,窒息感,冷汗,深夜独处,恐惧,ambient,abyss,eerie,drone,chill',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Echoes%20of%20Time.mp3',
    attribution: 'Kevin MacLeod - Echoes of Time (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'giant-wyrm',
    title: '巨兽潜伏 · 宿命阴云低铜管 (Giant Wyrm)',
    mood: 'dark_suspense',
    bpm: 80,
    tags: '幕后黑手,阴谋笼罩,钢琴低音,低音铜管,危险逼近,宿命压抑,villain,foreshadow,dark piano,brass',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Giant%20Wyrm.mp3',
    attribution: 'Kevin MacLeod - Giant Wyrm (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'ishikari-lore',
    title: '古风迷局 · 幽夜琴笛悬疑 (Ishikari Lore)',
    mood: 'dark_suspense',
    bpm: 82,
    tags: '古风悬疑,夜探,宫闱秘密,古筝,竹笛,神秘,宿命感,东方诡谲,ancient mystery,flute,koto,mystical',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Ishikari%20Lore.mp3',
    attribution: 'Kevin MacLeod - Ishikari Lore (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'eastminster-rain',
    title: '雨夜拨弦 · 宿命暗涌 (Eastminster)',
    mood: 'dark_suspense',
    bpm: 51,
    tags: '雨夜,雨声,拨弦,暴风雨前夕,隐忍蓄谋,宿命暗涌,东方暗黑,冷寂,rain,plucked,stoic,omen',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Eastminster.mp3',
    attribution: 'Kevin MacLeod - Eastminster (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'shadowlands-codex',
    title: '暗影密卷 · 紧绷群弦惊悚 (Shadowlands Codex)',
    mood: 'dark_suspense',
    bpm: 78,
    tags: '惊悚,真相败露,瞳孔地震,冷汗,群弦震音,背脊发凉,心理压迫,strings,tremolo,shock,unnerving',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Shadowlands%207%20-%20Codex.mp3',
    attribution: 'Kevin MacLeod - Shadowlands 7 - Codex (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'ghost-story',
    title: '午夜惊魂 · 空灵水琴悬念 (Ghost Story)',
    mood: 'dark_suspense',
    bpm: 68,
    tags: '诡异,幻觉,噩梦,午夜,颤音琴,水琴,钢琴单音,悬念丛生,灵异感,ghost,nightmare,mysterious,vibraphone',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Ghost%20Story.mp3',
    attribution: 'Kevin MacLeod - Ghost Story (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'symmetry-pulse',
    title: 'AI 冷眼 · 冰冷科技悬念 (Symmetry)',
    mood: 'dark_suspense',
    bpm: 86,
    tags: 'AI,算法,系统接管,冰冷科技,数据监控,泡沫前夜,电子悬疑,未来感,sci-fi,ai,cyber,cold,synth,suspense',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Symmetry.mp3',
    attribution: 'Kevin MacLeod - Symmetry (CC BY 4.0, Short Drama Popular BGM)',
  },
  // sad_destiny (+7 -> 10)
  {
    slug: 'gymnopedie-no-1',
    title: '荒凉余生 · 萨蒂极简悲悯钢琴 (Gymnopedie No.1)',
    mood: 'sad_destiny',
    bpm: 60,
    tags: '萨蒂,极简钢琴,空旷,疏离,物是人非,看透世态炎凉,心如死灰,文艺悲伤,satie,gymnopedie,minimal piano,empty',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Gymnopedie%20No%201.mp3',
    attribution: 'Erik Satie / Kevin MacLeod - Gymnopedie No. 1 (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'bittersweet-cello',
    title: '苦尽微澜 · 悲欣交集大提琴 (Bittersweet)',
    mood: 'sad_destiny',
    bpm: 73,
    tags: '大提琴,钢琴,人声吟唱,苦涩,隐忍流泪,重逢心酸,留暖,不离不弃,bittersweet,cello,choir,touching',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Bittersweet.mp3',
    attribution: 'Kevin MacLeod - Bittersweet (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'mourning-song',
    title: '泣血挽歌 · 双簧管大提琴悲鸣 (Mourning Song)',
    mood: 'sad_destiny',
    bpm: 57,
    tags: '双簧管,大提琴,死别,葬礼,重病,哀莫大于心死,凄惨,催泪,oboe,cello,mourning,elegy,grief',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Mourning%20Song.mp3',
    attribution: 'Kevin MacLeod - Mourning Song (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'wounded-strings',
    title: '遍体鳞伤 · 战损虐恋钢琴弦乐 (Wounded)',
    mood: 'sad_destiny',
    bpm: 50,
    tags: '战损,受辱后独处,遍体鳞伤,虐恋,心碎钢琴,弦乐铺底,无助,蜷缩,wounded,hurt,piano strings,broken',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Wounded.mp3',
    attribution: 'Kevin MacLeod - Wounded (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'loss-piano',
    title: '一无所有 · 破产清零独奏钢琴 (Loss)',
    mood: 'sad_destiny',
    bpm: 58,
    tags: '破产,清零,资不抵债,众叛亲离,拉黑,空荡房间,失去一切,独奏钢琴,loss,bankrupt,abandoned,solo piano',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Loss.mp3',
    attribution: 'Kevin MacLeod - Loss (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'despair-and-triumph',
    title: '绝境微光 · 至暗时刻深沉钢琴 (Despair and Triumph)',
    mood: 'sad_destiny',
    bpm: 43,
    tags: '至暗时刻,轻生边缘,天台,桥洞,绝望到底,深沉低音钢琴,命运转折,despair,rock bottom,dark piano',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Despair%20and%20Triumph.mp3',
    attribution: 'Kevin MacLeod - Despair and Triumph (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'man-down-cellos',
    title: '跌落谷底 · 悲怆重奏弦乐 (Man Down)',
    mood: 'sad_destiny',
    bpm: 53,
    tags: '跌落神坛,男主落泪,尊严扫地,被泼水,群大提琴,中提琴,电钢,悲怆沉重,man down,humiliated,cellos,violas,heavy',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Man%20Down.mp3',
    attribution: 'Kevin MacLeod - Man Down (CC BY 4.0, Short Drama Popular BGM)',
  },
  // quirky_irony (+7 -> 10)
  {
    slug: 'monkeys-spinning-monkeys',
    title: '百亿神曲 · 欢脱竹笛日常 (Monkeys Spinning Monkeys)',
    mood: 'quirky_irony',
    bpm: 144,
    tags: '抖音神曲,欢脱,竹笛,日常搞笑,活宝,耍宝,轻松愉快,喜剧开场,flute,viral,bouncy,happy,comedy',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Monkeys%20Spinning%20Monkeys.mp3',
    attribution: 'Kevin MacLeod - Monkeys Spinning Monkeys (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'investigations-pluck',
    title: '全民吃瓜 · 探案抓包拨弦 (Investigations)',
    mood: 'quirky_irony',
    bpm: 94,
    tags: '吃瓜,抓包,探案,查岗,翻手机,鬼鬼祟祟,拨弦,抖音高频,好奇,pizzicato,detective,snooping,gossip',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Investigations.mp3',
    attribution: 'Kevin MacLeod - Investigations (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'hidden-agenda',
    title: '暗藏心机 · 绿茶算计密谋 (Hidden Agenda)',
    mood: 'quirky_irony',
    bpm: 132,
    tags: '心机,绿茶,白莲花,打小算盘,势利亲戚,表面客套,暗中算计,木琴拨弦,cunning,scheming,relatives,hypocrisy',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Hidden%20Agenda.mp3',
    attribution: 'Kevin MacLeod - Hidden Agenda (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'marty-gots-a-plan',
    title: '歪点子上线 · 鬼马整蛊计划 (Marty Gots a Plan)',
    mood: 'quirky_irony',
    bpm: 140,
    tags: '歪点子,整蛊,小聪明,合伙忽悠,摆摊创业趣事,鬼马,马林巴,轻快滑稽,plan,mischief,marimba,playful',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Marty%20Gots%20a%20Plan.mp3',
    attribution: 'Kevin MacLeod - Marty Gots a Plan (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'jaunty-gumption',
    title: '大型翻车 · 嘴硬打脸喜剧 (Jaunty Gumption)',
    mood: 'quirky_irony',
    bpm: 146,
    tags: '翻车,嘴硬,吹牛破功,装逼失败,社死现场,风琴马林巴,欢快反讽,awkward fail,bragging,organ,slapstick',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Jaunty%20Gumption.mp3',
    attribution: 'Kevin MacLeod - Jaunty Gumption (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'local-forecast-elevator',
    title: '电梯间尴尬 · 职场摸鱼爵士 (Local Forecast)',
    mood: 'quirky_irony',
    bpm: 82,
    tags: '电梯尴尬,相亲冷场,职场摸鱼,假笑营业,死寂空气,复古电梯音乐,无语凝噎,elevator,bossanova,awkward silence,office',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Local%20Forecast%20-%20Elevator.mp3',
    attribution: 'Kevin MacLeod - Local Forecast - Elevator (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'shenyang-folk',
    title: '市井烟火 · 二胡琵琶热闹民乐 (Shenyang)',
    mood: 'quirky_irony',
    bpm: 130,
    tags: '中国风,二胡,琵琶,扬琴,市井烟火,煎饼摊,过年串门,亲戚围观,喜庆热闹,国风轻快,erhu,pipa,yangqin,folk,bustling',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Shenyang.mp3',
    attribution: 'Kevin MacLeod - Shenyang (CC BY 4.0, Short Drama Popular BGM)',
  },
  // climax_epic (+7 -> 10)
  {
    slug: 'clash-defiant',
    title: '万众俯首 · 战角合唱史诗 (Clash Defiant)',
    mood: 'climax_epic',
    bpm: 170,
    tags: '战神归来,号角,史诗合唱,全场震惊,跪迎,身份揭晓,巅峰对决,气场全开,war horn,choir,epic,domination',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Clash%20Defiant.mp3',
    attribution: 'Kevin MacLeod - Clash Defiant (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'black-vortex',
    title: '狂澜逆转 · 满编管弦风暴 (Black Vortex)',
    mood: 'climax_epic',
    bpm: 163,
    tags: '惊天反转,满编交响,铜管轰鸣,绝境反杀,正面硬刚,大结局高潮,风暴爆发,orchestra,brass,storm,climax',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Black%20Vortex.mp3',
    attribution: 'Kevin MacLeod - Black Vortex (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'corruption-choir',
    title: '审判降临 · 暗黑合唱压顶 (Corruption)',
    mood: 'climax_epic',
    bpm: 160,
    tags: '复仇清算,恶人遭报应,暗黑史诗,人声合唱,战鼓号角,宿命审判,威严震慑,reckoning,dark epic,choir,vengeance',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Corruption.mp3',
    attribution: 'Kevin MacLeod - Corruption (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'cipher-tech-rise',
    title: '科技崛起 · 创业逆袭电音 (Cipher)',
    mood: 'climax_epic',
    bpm: 150,
    tags: '科技创业,AI逆袭,小舟科技,发布会,代码飞驰,签大单,现代电子律动,昂扬高燃,startup,tech,ai,electronic,uplifting,success',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Cipher2.mp3',
    attribution: 'Kevin MacLeod - Cipher (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'laser-groove-trap',
    title: '高能卡点 · 现代 Trap 电音爽曲 (Laser Groove)',
    mood: 'climax_epic',
    bpm: 140,
    tags: '高能打脸,爽剧卡点,Trap,电音节拍,亮底牌,甩合同,现代都市逆袭,酷炫,trap,edm,beat,cool,slap',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Laser%20Groove.mp3',
    attribution: 'Kevin MacLeod - Laser Groove (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'rocket-power-funk',
    title: '火力全开 · 强力贝斯开单冲锋 (Rocket Power)',
    mood: 'climax_epic',
    bpm: 120,
    tags: '销售开单,业绩夺冠,团队冲锋,摇滚放克,强力贝斯,干劲十足,逆袭翻身,funk,rock,bass,hustle,victory',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Rocket%20Power.mp3',
    attribution: 'Kevin MacLeod - Rocket Power (CC BY 4.0, Short Drama Popular BGM)',
  },
  {
    slug: 'strength-of-the-titans',
    title: '泰坦觉醒 · 霸气低铜管战歌 (Strength of the Titans)',
    mood: 'climax_epic',
    bpm: 85,
    tags: '王者登场,慢动作出场,大佬压场,低音铜管,沉稳霸气,每一步都踩在鼓点,titan,slow-mo,entrance,heavy brass,majestic',
    url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Strength%20of%20the%20Titans.mp3',
    attribution: 'Kevin MacLeod - Strength of the Titans (CC BY 4.0, Short Drama Popular BGM)',
  },
]

let purgedLegacyBuiltin = false

/** 一次性清理历史遗留的本地合成器 `builtin` 曲目与静态文件 */
export async function purgeLegacyBuiltinBgmTracks(): Promise<number> {
  if (purgedLegacyBuiltin) return 0
  purgedLegacyBuiltin = true
  try {
    const legacyRows = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.source, 'builtin'))
    if (legacyRows.length > 0) {
      await db.delete(schema.bgmTracks).where(eq(schema.bgmTracks.source, 'builtin'))
      logTaskProgress('BGMLibrary', 'purged-legacy-builtin', { count: legacyRows.length })
    }
    const builtinDir = path.join(STORAGE_ROOT, 'bgm', 'builtin')
    if (fs.existsSync(builtinDir)) {
      await fsp.rm(builtinDir, { recursive: true, force: true }).catch(() => {})
    }
    return legacyRows.length
  } catch (err: any) {
    logTaskWarn('BGMLibrary', 'purge-legacy-builtin-failed', { error: String(err?.message || err) })
    return 0
  }
}

async function probeAudioDurationSec(absPath: string, fallback: number): Promise<number> {
  try {
    const suite = await checkFfmpegSuite()
    if (!suite.ffprobe) return fallback
    return await new Promise<number>((resolve) => {
      ffmpeg.ffprobe(absPath, (err, md) => {
        const d = Number(md?.format?.duration)
        resolve(!err && Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : fallback)
      })
    })
  } catch {
    return fallback
  }
}

export async function listBgmTracks() {
  await purgeLegacyBuiltinBgmTracks()
  return db.select().from(schema.bgmTracks).orderBy(desc(schema.bgmTracks.id))
}

async function generateViaMinimaxMusic(cfg: AIConfig, prompt: string): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const endpoint = joinProviderUrl(cfg.baseUrl || 'https://api.minimaxi.com', '/v1', '/music_generation')
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: cfg.model || 'music-1.5',
      prompt,
      lyrics: '[Inst]',
      audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3' },
    }),
    signal: AbortSignal.timeout(90_000),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`MiniMax 音乐生成失败 (${resp.status}): ${text.slice(0, 240)}`)
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const hexAudio = json?.data?.audio
  if (typeof hexAudio === 'string' && hexAudio.length > 1000) {
    return { buffer: Buffer.from(hexAudio, 'hex'), ext: 'mp3' }
  }
  const audioUrl = json?.data?.audio_url || json?.audio_url
  if (typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
    const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(30_000) })
    if (!dl.ok) throw new Error(`下载 MiniMax 音乐失败 (${dl.status})`)
    return { buffer: Buffer.from(await dl.arrayBuffer()), ext: 'mp3' }
  }
  throw new Error(`MiniMax 音乐响应未包含音频数据: ${text.slice(0, 240)}`)
}

async function generateViaSunoMusic(cfg: AIConfig, prompt: string): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const base = (cfg.baseUrl || 'https://api.suno.ai').replace(/\/+$/, '')
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    'Content-Type': 'application/json',
  }
  const submitResp = await fetch(`${base}/suno/submit/music`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      mv: cfg.model || 'chirp-v4',
      make_instrumental: true,
      gpt_description_prompt: prompt,
    }),
    signal: AbortSignal.timeout(30_000),
  })
  const submitText = await submitResp.text()
  if (!submitResp.ok) throw new Error(`Suno 音乐任务提交失败 (${submitResp.status}): ${submitText.slice(0, 240)}`)
  let submitJson: any = null
  try { submitJson = JSON.parse(submitText) } catch {}
  const taskId = String(submitJson?.data || submitJson?.id || submitJson?.task_id || '').trim()
  if (!taskId) throw new Error(`Suno 未返回任务 ID: ${submitText.slice(0, 240)}`)

  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 3000))
    const pollResp = await fetch(`${base}/suno/fetch/${taskId}`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(20_000),
    })
    if (!pollResp.ok) continue
    const pollJson: any = await pollResp.json().catch(() => null)
    const status = String(pollJson?.data?.status || pollJson?.status || '').toUpperCase()
    if (status === 'FAILURE' || status === 'FAILED') {
      throw new Error(`Suno 音乐生成失败: ${pollJson?.data?.fail_reason || pollJson?.message || status}`)
    }
    const items = Array.isArray(pollJson?.data?.data) ? pollJson.data.data : []
    const audioUrl = items[0]?.audio_url || pollJson?.data?.audio_url
    if ((status === 'SUCCESS' || status === 'COMPLETED') && typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
      const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(45_000) })
      if (!dl.ok) throw new Error(`下载 Suno 音乐失败 (${dl.status})`)
      return { buffer: Buffer.from(await dl.arrayBuffer()), ext: 'mp3' }
    }
  }
  throw new Error(`Suno 音乐生成轮询超时 (${taskId})`)
}

async function generateViaOpenaiMusic(cfg: AIConfig, prompt: string): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const url = joinProviderUrl(cfg.baseUrl || 'https://api.openai.com', '/v1', '/chat/completions')
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: cfg.model || 'gpt-4o-audio-preview',
      modalities: ['text', 'audio'],
      audio: { format: 'mp3' },
      messages: [
        { role: 'user', content: `Generate pure instrumental cinematic background music, no vocals: ${prompt}` },
      ],
    }),
    signal: AbortSignal.timeout(90_000),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`OpenAI 兼容音乐端点失败 (${resp.status}): ${text.slice(0, 240)}`)
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const b64 = json?.choices?.[0]?.message?.audio?.data
  if (typeof b64 === 'string' && b64.length > 1000) {
    return { buffer: Buffer.from(b64, 'base64'), ext: 'mp3' }
  }
  throw new Error(`OpenAI 兼容音乐端点未返回音频数据: ${text.slice(0, 240)}`)
}

/**
 * 调用真实 AI 音乐模型生成一首定制 BGM 并自动沉淀入 `bgm_tracks` 曲库。
 * 绝不使用本地程序化合成器兜底；未配置或调用失败时直接抛错。
 */
export async function generateBgmTrack(params: {
  title?: string
  mood?: string
  prompt?: string
  durationSec?: number
  bpm?: number
  configId?: number
  model?: string
}) {
  await purgeLegacyBuiltinBgmTracks()

  const baseCfg = params.configId
    ? await getConfigById(params.configId)
    : await getActiveConfig('music')
  if (!baseCfg || !baseCfg.apiKey) {
    throw new Error('未配置启用的音乐生成（Music）服务，请先在「设置 → AI 服务 → 音乐生成」中添加火山方舟或其他音乐模型')
  }

  const cfg: AIConfig = {
    ...baseCfg,
    model: params.model?.trim() || baseCfg.model,
  }
  const provider = cfg.provider.toLowerCase()
  const mood = (params.mood || 'dark_suspense').trim()
  const preset = MOOD_PRESETS[mood] || MOOD_PRESETS.dark_suspense
  const durationSec = Math.max(10, Math.min(180, Number(params.durationSec) || 35))
  const bpm = Number(params.bpm) || preset.defaultBpm
  const prompt = (params.prompt || `${mood} cinematic short drama underscore, rich texture, seamless background mood`).trim()
  const title = (params.title || `${preset.titlePrefix} · AI 配乐`).trim()

  logTaskProgress('BGMLibrary', 'generate-start', { provider, model: cfg.model, mood, durationSec, bpm })

  let audioResult: { buffer: Buffer; ext: 'mp3' | 'wav' }
  if (provider === 'volcengine') {
    const mm = String(Math.floor(durationSec / 60)).padStart(2, '0')
    const ss = String(durationSec % 60).padStart(2, '0')
    const arkPrompt = `[00:00-${mm}:${ss}] Pure instrumental cinematic background music soundtrack for short drama, strictly no vocals, no speech, no dialogue. Mood: ${mood}. Tempo: ${bpm} BPM. Musical direction: ${prompt}`
    const res = await runVolcengineArkAudioTask(cfg, {
      prompt: arkPrompt,
      preferStem: 'music',
      durationSec,
      outputFormat: 'mp3',
    })
    audioResult = { buffer: res.buffer, ext: res.ext }
  } else if (provider === 'minimax') {
    audioResult = await generateViaMinimaxMusic(cfg, `${mood}, ${bpm} BPM, instrumental only: ${prompt}`)
  } else if (provider === 'suno') {
    audioResult = await generateViaSunoMusic(cfg, `${mood}, ${bpm} BPM, instrumental cinematic underscore: ${prompt}`)
  } else if (provider === 'openai') {
    audioResult = await generateViaOpenaiMusic(cfg, `${mood}, ${bpm} BPM: ${prompt}`)
  } else {
    throw new Error(`不支持的音乐生成服务商：${cfg.provider}`)
  }

  const aiDir = path.join(STORAGE_ROOT, 'bgm', 'ai')
  await fsp.mkdir(aiDir, { recursive: true })
  const filename = `${uuid()}.${audioResult.ext}`
  const relUrl = `static/bgm/ai/${filename}`
  const absPath = path.join(DATA_ROOT, relUrl)
  await fsp.writeFile(absPath, audioResult.buffer)

  const actualDuration = await probeAudioDurationSec(absPath, durationSec)

  const ts = now()
  const res = await db.insert(schema.bgmTracks).values({
    title,
    mood,
    tags: `${preset.tags},AI生成,${provider}`,
    bpm,
    durationSec: actualDuration,
    audioUrl: relUrl,
    source: 'ai_generated',
    prompt,
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  return createdRow
}

/** 使用 ffprobe 严格校验音频文件是否包含有效音频流并返回真实时长（秒） */
async function probeValidAudioDurationSec(absPath: string): Promise<number> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffprobe) {
    const stat = await fsp.stat(absPath).catch(() => null)
    if (!stat || stat.size < 1024) throw new Error('音频文件为空或损坏')
    return 30
  }
  return await new Promise<number>((resolve, reject) => {
    ffmpeg.ffprobe(absPath, (err, md) => {
      if (err || !md) return reject(new Error(`无效的音频文件（ffprobe 解析失败）: ${err?.message || 'unknown'}`))
      const hasAudio = Array.isArray(md.streams) && md.streams.some((s: any) => s?.codec_type === 'audio')
      const duration = Number(md?.format?.duration)
      if (!hasAudio || !Number.isFinite(duration) || duration <= 0.5) {
        return reject(new Error('文件不包含有效音频流或时长异常'))
      }
      resolve(Math.round(duration * 10) / 10)
    })
  })
}

export async function uploadBgmTrack(
  file: unknown,
  meta: { title?: string; mood?: string; tags?: string; bpm?: number },
) {
  await purgeLegacyBuiltinBgmTracks()
  const saved = await saveAudioUpload(file)
  const absPath = path.join(DATA_ROOT, saved.path)
  let durationSec: number
  try {
    durationSec = await probeValidAudioDurationSec(absPath)
  } catch (err) {
    await fsp.unlink(absPath).catch(() => {})
    throw err instanceof AudioUploadError ? err : new AudioUploadError((err as Error)?.message || '无效音频文件')
  }

  const ts = now()
  const title = (meta.title || saved.name.replace(/\.[^.]+$/, '') || '自定义配乐').trim()
  const rawMood = (meta.mood || '').trim()
  const mood = (!rawMood || rawMood === 'auto')
    ? inferMoodFromSceneText(`${title} ${meta.tags || ''} ${saved.name}`)
    : rawMood
  const preset = MOOD_PRESETS[mood]
  const bpm = Number(meta.bpm) > 0 ? Math.round(Number(meta.bpm)) : (preset?.defaultBpm || 90)
  const tags = (meta.tags || preset?.tags || mood).trim()

  const res = await db.insert(schema.bgmTracks).values({
    title,
    mood,
    tags,
    bpm,
    durationSec,
    audioUrl: saved.path,
    source: 'upload',
    prompt: null,
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  return createdRow
}

/** 从本机磁盘导入本地音频（如用户从汽水音乐客户端导出的 MP3/M4A/WAV）并自动入库 */
export async function importLocalBgmFile(params: {
  filePath: string
  title?: string
  mood?: string
  tags?: string
  bpm?: number
}) {
  await purgeLegacyBuiltinBgmTracks()
  const absSrc = path.resolve(String(params.filePath || '').trim())
  if (!absSrc || !fs.existsSync(absSrc)) {
    throw new AudioUploadError(`本地音频文件不存在：${absSrc}`)
  }
  const stat = await fsp.stat(absSrc)
  if (!stat.isFile()) throw new AudioUploadError(`路径不是文件：${absSrc}`)
  if (stat.size < 1024) throw new AudioUploadError('音频文件为空或过小')
  if (stat.size > AUDIO_MAX_BYTES) throw new AudioUploadError('音频文件大小不能超过 20MB')

  const ext = path.extname(absSrc).toLowerCase()
  if (!VALID_AUDIO_EXTS.has(ext)) {
    throw new AudioUploadError('仅支持 .mp3/.wav/.m4a/.aac 格式的音频文件')
  }

  const durationSec = await probeValidAudioDurationSec(absSrc)
  const destDir = path.join(STORAGE_ROOT, 'bgm', 'uploads')
  await fsp.mkdir(destDir, { recursive: true })
  const filename = `${uuid()}${ext}`
  const relUrl = `static/bgm/uploads/${filename}`
  const absDest = path.join(DATA_ROOT, relUrl)
  await fsp.copyFile(absSrc, absDest)

  const baseName = path.basename(absSrc, ext)
  const title = (params.title || baseName || '本地配乐').trim()
  const rawMood = (params.mood || '').trim()
  const mood = (!rawMood || rawMood === 'auto')
    ? inferMoodFromSceneText(`${title} ${params.tags || ''} ${baseName}`)
    : rawMood
  const preset = MOOD_PRESETS[mood]
  const bpm = Number(params.bpm) > 0 ? Math.round(Number(params.bpm)) : (preset?.defaultBpm || 90)
  const tags = (params.tags || preset?.tags || mood).trim()

  const ts = now()
  const res = await db.insert(schema.bgmTracks).values({
    title,
    mood,
    tags,
    bpm,
    durationSec,
    audioUrl: relUrl,
    source: 'upload',
    prompt: `Imported from local file: ${path.basename(absSrc)}`,
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  return createdRow
}

async function fetchAudioBufferWithRetry(url: string, maxAttempts = 2): Promise<Buffer> {
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'TuotuDramaStudio/1.0' },
        signal: AbortSignal.timeout(45_000),
      })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length < 10_000) throw new Error(`音频字节过小 (${buf.length} bytes)`)
      return buf
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 800 * attempt))
      }
    }
  }
  throw lastErr || new Error(`下载失败: ${url}`)
}

/** 启动离线装载：将仓库/安装包内置的精选配乐复制到本地存储并幂等入库（零网络请求） */
export async function ensureBundledBgmTracks(): Promise<{ seeded: number; copied: number }> {
  await purgeLegacyBuiltinBgmTracks()
  const curatedDir = path.join(STORAGE_ROOT, 'bgm', 'curated')
  await fsp.mkdir(curatedDir, { recursive: true })

  const existingRows = await db.select().from(schema.bgmTracks)
  const existingByUrl = new Map(existingRows.map(r => [r.audioUrl, r]))

  let seeded = 0
  let copied = 0
  for (const item of CURATED_SHORT_DRAMA_BGMS) {
    const bundledPath = resolveBundledCuratedMediaFile('bgm', item.slug)
    if (!bundledPath) continue

    const relUrl = `static/bgm/curated/${item.slug}.mp3`
    const absPath = path.join(DATA_ROOT, relUrl)
    const fileOk = fs.existsSync(absPath) && fs.statSync(absPath).size > 10_000
    if (!fileOk) {
      await fsp.copyFile(bundledPath, absPath)
      copied++
    }
    if (!existingByUrl.has(relUrl)) {
      const ts = now()
      const durationSec = getBundledCuratedDurationSec('bgm', item.slug, 90)
      await db.insert(schema.bgmTracks).values({
        title: item.title,
        mood: item.mood,
        tags: item.tags,
        bpm: item.bpm,
        durationSec,
        audioUrl: relUrl,
        source: 'curated',
        prompt: item.attribution,
        createdAt: ts,
        updatedAt: ts,
      })
      seeded++
    }
  }
  return { seeded, copied }
}

/** 同步 60 首抖音/汽水短剧同款高频公版纯音乐原曲到本地工作台曲库（优先离线内置包，缺失时再 4 并发下载） */
export async function syncCuratedShortDramaBgms(options: {
  onlyMissing?: boolean
  slugs?: string[]
} = {}) {
  await purgeLegacyBuiltinBgmTracks()
  const onlyMissing = options.onlyMissing !== false
  const slugFilter = options.slugs?.length ? new Set(options.slugs) : null
  const targets = slugFilter
    ? CURATED_SHORT_DRAMA_BGMS.filter(item => slugFilter.has(item.slug))
    : CURATED_SHORT_DRAMA_BGMS

  const curatedDir = path.join(STORAGE_ROOT, 'bgm', 'curated')
  await fsp.mkdir(curatedDir, { recursive: true })

  const existingRows = await listBgmTracks()
  const existingByUrl = new Map(existingRows.map(r => [r.audioUrl, r]))

  const pending: CuratedBgmSeed[] = []
  const skipped: string[] = []
  for (const item of targets) {
    const relUrl = `static/bgm/curated/${item.slug}.mp3`
    const absPath = path.join(DATA_ROOT, relUrl)
    const existing = existingByUrl.get(relUrl)
    const fileOk = fs.existsSync(absPath) && fs.statSync(absPath).size > 10_000
    if (onlyMissing && existing && fileOk) {
      skipped.push(item.slug)
    } else {
      pending.push(item)
    }
  }

  const downloaded: Array<{ item: CuratedBgmSeed; relUrl: string; durationSec: number }> = []
  const errors: Array<{ slug: string; title: string; url: string; error: string }> = []

  // 4 并发下载并经 ffprobe 校验音频流有效性，再串行写入 SQLite 避免锁竞争
  const CONCURRENCY = 4
  let cursor = 0
  const workers = Array.from({ length: Math.min(CONCURRENCY, pending.length) }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= pending.length) break
      const item = pending[idx]
      const relUrl = `static/bgm/curated/${item.slug}.mp3`
      const absPath = path.join(DATA_ROOT, relUrl)
      const tmpPath = path.join(curatedDir, `.tmp-${item.slug}-${uuid()}.mp3`)
      try {
        const bundledPath = resolveBundledCuratedMediaFile('bgm', item.slug)
        if (bundledPath) {
          await fsp.copyFile(bundledPath, absPath)
          const durationSec = getBundledCuratedDurationSec('bgm', item.slug, 90)
          downloaded.push({ item, relUrl, durationSec })
          logTaskProgress('BGMLibrary', 'curated-bundled', { slug: item.slug, mood: item.mood, durationSec })
          continue
        }
        const buf = await fetchAudioBufferWithRetry(item.url, 2)
        await fsp.writeFile(tmpPath, buf)
        const durationSec = await probeValidAudioDurationSec(tmpPath)
        if (durationSec < 15) {
          throw new Error(`曲目时长过短 (${durationSec}s)`)
        }
        await fsp.rename(tmpPath, absPath)
        downloaded.push({ item, relUrl, durationSec })
        logTaskProgress('BGMLibrary', 'curated-synced', { slug: item.slug, mood: item.mood, durationSec })
      } catch (err: any) {
        await fsp.unlink(tmpPath).catch(() => {})
        const msg = String(err?.message || err)
        logTaskWarn('BGMLibrary', 'curated-sync-failed', { slug: item.slug, url: item.url, error: msg })
        errors.push({ slug: item.slug, title: item.title, url: item.url, error: msg })
      }
    }
  })
  await Promise.all(workers)

  const added: any[] = []
  for (const { item, relUrl, durationSec } of downloaded) {
    const existing = existingByUrl.get(relUrl)
    const ts = now()
    if (existing) {
      await db.update(schema.bgmTracks)
        .set({
          title: item.title,
          mood: item.mood,
          tags: item.tags,
          bpm: item.bpm,
          durationSec,
          source: 'curated',
          prompt: item.attribution,
          updatedAt: ts,
        })
        .where(eq(schema.bgmTracks.id, existing.id))
      const [updatedRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, existing.id))
      added.push(updatedRow)
    } else {
      const res = await db.insert(schema.bgmTracks).values({
        title: item.title,
        mood: item.mood,
        tags: item.tags,
        bpm: item.bpm,
        durationSec,
        audioUrl: relUrl,
        source: 'curated',
        prompt: item.attribution,
        createdAt: ts,
        updatedAt: ts,
      })
      const id = getInsertId(res)
      const [createdRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
      added.push(createdRow)
    }
  }

  const tracks = await listBgmTracks()
  return {
    added_count: added.length,
    skipped_count: skipped.length,
    error_count: errors.length,
    total_library_count: tracks.length,
    added,
    skipped,
    errors,
    tracks,
  }
}

export async function updateBgmTrack(
  id: number,
  patch: { title?: string; mood?: string; tags?: string; bpm?: number },
) {
  const [existing] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  if (!existing) throw new Error(`配乐 #${id} 不存在`)

  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof patch.title === 'string' && patch.title.trim()) updates.title = patch.title.trim()
  if (typeof patch.mood === 'string' && patch.mood.trim()) updates.mood = patch.mood.trim()
  if (typeof patch.tags === 'string') updates.tags = patch.tags.trim()
  if (patch.bpm != null && Number.isFinite(Number(patch.bpm)) && Number(patch.bpm) > 0) {
    updates.bpm = Math.round(Number(patch.bpm))
  }

  await db.update(schema.bgmTracks).set(updates).where(eq(schema.bgmTracks.id, id))
  const [updated] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  return updated
}

export async function deleteBgmTrack(id: number) {
  const [existing] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  if (!existing) throw new Error(`配乐 #${id} 不存在`)

  await db.delete(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))

  // 若无其他曲目引用同一音频且文件位于受控目录内，一并清理磁盘文件
  const remaining = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.audioUrl, existing.audioUrl))
  if (
    remaining.length === 0
    && (existing.audioUrl.startsWith('static/bgm/') || existing.audioUrl.startsWith('static/uploads/'))
  ) {
    const absPath = path.join(DATA_ROOT, existing.audioUrl)
    await fsp.unlink(absPath).catch(() => {})
  }
  return { deleted_id: id, title: existing.title }
}

const MOOD_KEYWORDS: Record<string, Array<{ re: RegExp; weight: number }>> = {
  climax_epic: [
    { re: /高燃|决战|战神|王者|史诗|大佬出场|亮明身份|打脸|逆袭|翻盘|反击|终幕|审判|正面对决|夺回|千军万马/gu, weight: 3.5 },
    { re: /高潮|爆发|追逐|重生|震撼|宏大|揭晓真相|霸气|巅峰|掌声|爽点|逃|枪|炸/gu, weight: 2.2 },
    { re: /\b(climax|epic|battle|revenge|comeback|sovereign|reveal|explosion|chase|triumph|finale|heroic)\b/gi, weight: 3.0 },
  ],
  conflict_tension: [
    { re: /强制清场|清场|豪门对峙|剑拔弩张|紧绷弦乐|低频鼓点|压迫节奏|逼迫|讨债|威慑|保安|拆迁|踩碎|碾碎|泼水/gu, weight: 3.5 },
    { re: /冲突|压迫|对峙|博弈|争吵|羞辱|嘲讽|冷笑|踹|冲|闯|推开|暴力|抢|打|骂|怒|紧迫|紧绷|反派|打斗|谈判|强势/gu, weight: 2.3 },
    { re: /\b(conflict|tension|confrontation|humiliat\w*|threat|standoff|urgent|slap|fight|pressure|boss)\b/gi, weight: 2.8 },
  ],
  dark_suspense: [
    { re: /悬疑|黑化|觉醒|暗夜|不祥|低频嗡鸣|地下室|面具|诡谲|诡异|八音盒|阴谋|暗流|抽丝剥茧|骤然抽空/gu, weight: 3.2 },
    { re: /霓虹|秘密|低笑|冷峻|暴雨|压抑|低沉|调查|跟踪|潜行|试探|交易|迷雾|走廊|悬念|不安|悬停|冷意|变灰|僵硬|血|火/gu, weight: 1.8 },
    { re: /\b(suspense|mystery|dark|ominous|noir|secret|shadow|eerie|creepy|awakening|stealth|gloom)\b/gi, weight: 2.8 },
  ],
  sad_destiny: [
    { re: /单音钢琴|酸楚|虐心|催泪|哭戏|心碎|破产|欠债|桥洞|病倒|绝望|诀别|拉黑|背叛|分手|委屈与不甘/gu, weight: 3.6 },
    { re: /悲伤|悲|泪|哭|孤独|委屈|不甘|落魄|失业|疲惫|告别|离别|灰烬|苍凉|凄凉|宿命|沉重|回忆|雨声|克制/gu, weight: 2.0 },
    { re: /\b(sad|heartbreak|tears|cry\w*|lonely|despair|betray\w*|ruin|grief|melancholy|tragic|farewell|regret)\b/gi, weight: 2.8 },
  ],
  quirky_irony: [
    { re: /搞笑|吃瓜|整活|滑稽|荒诞|乌龙|尴尬|黑色幽默|相亲|呆萌|八卦|偷听|鬼祟|算计|反讽|调侃|荒唐/gu, weight: 3.5 },
    { re: /小丑|魔术|气球|圆舞|讽刺|闹|喜剧|无语|大管|拨弦/gu, weight: 1.6 },
    { re: /\b(quirky|irony|funny|comedy|awkward|sneaky|gossip|clown|absurd|mischief|silly)\b/gi, weight: 2.8 },
  ],
  warm_healing: [
    { re: /温情|治愈|甜宠|心动|撒糖|表白|恋爱|浪漫|暧昧|破涕为笑|温柔钢琴|轻柔温暖|童趣|俏皮|重逢|和解/gu, weight: 3.4 },
    { re: /病房|孩子|男孩|微笑|温柔|温暖|阳光|希望|亲情|感动|暖意|轻快|约会|午后|舒适|暖光|爵士|明亮|上扬|自信|庄重|仪式感/gu, weight: 2.1 },
    { re: /\b(warm|healing|sweet|romance|romantic|gentle|tender|hope|smile|love|cozy|upbeat|bright)\b/gi, weight: 2.8 },
  ],
}

const RELATED_MOODS: Record<string, string[]> = {
  conflict_tension: ['dark_suspense', 'climax_epic'],
  dark_suspense: ['conflict_tension', 'sad_destiny'],
  sad_destiny: ['dark_suspense', 'warm_healing'],
  climax_epic: ['conflict_tension', 'dark_suspense'],
  warm_healing: ['sad_destiny', 'quirky_irony'],
  quirky_irony: ['warm_healing', 'dark_suspense'],
}

/** 按场景描述/氛围/配乐提示文本做加权情绪打分，返回最匹配的短剧情绪标签 */
export function inferMoodFromSceneText(text: string): string {
  const s = String(text || '').trim()
  if (!s) return 'dark_suspense'

  const scores: Record<string, number> = {
    warm_healing: 0,
    conflict_tension: 0,
    dark_suspense: 0,
    sad_destiny: 0,
    quirky_irony: 0,
    climax_epic: 0,
  }

  for (const [mood, rules] of Object.entries(MOOD_KEYWORDS)) {
    for (const rule of rules) {
      const matches = s.match(rule.re)
      if (matches?.length) {
        scores[mood] += Math.min(matches.length, 4) * rule.weight
      }
    }
  }

  // 语义防误判：重症病房+孩子+微笑/温暖不应被气球/小丑误判为荒诞搞笑或纯悲剧
  if (/病床|重症|病房/u.test(s) && /男孩|孩子|温柔|温暖|暖意|微笑|破涕为笑|童趣/u.test(s)) {
    scores.warm_healing += 4.5
    scores.quirky_irony = Math.max(0, scores.quirky_irony - 3)
  }

  let bestMood = 'dark_suspense'
  let bestScore = 0
  const priorityOrder = ['conflict_tension', 'climax_epic', 'sad_destiny', 'warm_healing', 'quirky_irony', 'dark_suspense']
  for (const mood of priorityOrder) {
    if (scores[mood] > bestScore) {
      bestScore = scores[mood]
      bestMood = mood
    }
  }
  return bestScore > 0 ? bestMood : 'dark_suspense'
}

export interface BgmTrackCandidate {
  id: number
  title: string
  mood: string
  tags?: string | null
  bpm?: number | null
  durationSec?: number | null
  audioUrl: string
  source: string
  prompt?: string | null
}

function tokenizeTrackKeywords(track: BgmTrackCandidate): string[] {
  const raw = `${track.tags || ''},${track.title || ''}`
  const parts = raw
    .split(/[,，、;；·\s/()（）|]+/u)
    .map(t => t.trim().toLowerCase())
    .filter(t => t.length >= 2)
  return Array.from(new Set(parts))
}

/**
 * 多维打分选曲引擎：综合情绪主类、分镜 bgm_prompt 器乐/氛围词、场景关键词、BPM 节奏契合度、
 * 用户本地导入汽水曲目偏好以及同集多段去重，选出最适合当前时间段的 BGM。
 */
export function selectBestBgmTrack<T extends BgmTrackCandidate>(
  tracks: T[],
  criteria: {
    mood: string
    bgmPrompt?: string
    sceneText?: string
    targetDurationSec?: number
    usedTrackIds?: Set<number>
  },
): T | null {
  const eligible = tracks.filter(t => t.source !== 'builtin')
  if (!eligible.length) return null

  const bgmPromptLower = String(criteria.bgmPrompt || '').toLowerCase()
  const sceneTextLower = String(criteria.sceneText || '').toLowerCase()
  const combinedLower = `${bgmPromptLower} ${sceneTextLower}`
  const related = RELATED_MOODS[criteria.mood] || []

  const wantsFast = /快节奏|紧迫|鼓点|高燃|追逐|打脸|冲锋|急促|爆发|吃瓜|快切|urgent|fast|drums|upbeat|chase|action/u.test(combinedLower)
  const wantsSlow = /缓慢|单音|极简|静默|克制|轻柔|沉静|酸楚|独白|缓慢推进|slow|gentle|solo|minimal|quiet|calm/u.test(combinedLower)

  const sameMoodCount = eligible.filter(t => t.mood === criteria.mood).length

  let best: T | null = null
  let bestScore = -Infinity

  for (const track of eligible) {
    let score = 0

    // 1. 情绪主类匹配
    if (track.mood === criteria.mood) {
      score += 40
    } else if (related.includes(track.mood)) {
      score += 10
    }

    // 2. 细分标签与器乐关键词命中（分镜师 bgm_prompt 权重加倍）
    const tokens = tokenizeTrackKeywords(track)
    let promptHits = 0
    let sceneHits = 0
    for (const tok of tokens) {
      if (bgmPromptLower && bgmPromptLower.includes(tok)) {
        promptHits++
      } else if (sceneTextLower && sceneTextLower.includes(tok)) {
        sceneHits++
      }
    }
    score += Math.min(promptHits, 6) * 14
    score += Math.min(sceneHits, 6) * 7

    // 3. BPM 节奏契合度
    const bpm = Number(track.bpm) || 90
    if (wantsFast && bpm >= 108) score += 6
    if (wantsSlow && bpm <= 82) score += 6

    // 4. 时长覆盖度（尽量避免超短音频频繁循环）
    const dur = Number(track.durationSec) || 30
    if (criteria.targetDurationSec && dur >= criteria.targetDurationSec) {
      score += 2
    }

    // 5. 用户主动上传/导入（如从汽水音乐导出的曲目）同分优先
    if (track.source === 'upload') {
      score += 4
    }

    // 6. 同集分段去重：同一情绪有多首曲目时，优先避免相邻/同集重复使用同一首
    if (criteria.usedTrackIds?.has(track.id) && sameMoodCount > 1) {
      score -= 18
    }

    if (score > bestScore) {
      bestScore = score
      best = track
    }
  }

  return best || eligible[0]
}
