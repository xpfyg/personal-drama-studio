/**
 * 短剧常用音效库服务（SFX Library）
 * - 支持同步 36 首来自 Wikimedia Commons / Gravity Sound 的免费真实短剧拟音与转场音效（经 FFmpeg 统一规范化为 48kHz MP3）
 * - 支持用户上传 / 本机导入音效并自动智能打分类与双语场景标签
 * - 支持在智能精剪时间线构建时，结合每个分镜的 sound_effect 与剧情动作自动匹配并铺入音效轨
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
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'
import type { TimelineSfxClip, TimelineVideoClip } from './timeline-types.js'

const VALID_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac'])

export const SFX_CATEGORIES: Record<string, { labelZh: string; labelEn: string; defaultTags: string }> = {
  action_impact: { labelZh: '动作打击', labelEn: 'Action & Impact', defaultTags: '打击,动作,冲击,action,impact' },
  foley_life: { labelZh: '门窗脚步', labelEn: 'Foley & Life', defaultTags: '门窗,脚步,生活拟音,foley,life' },
  digital_office: { labelZh: '数码职场', labelEn: 'Digital & Office', defaultTags: '手机,消息,办公,数码,digital,office' },
  weather_env: { labelZh: '天气环境', labelEn: 'Weather & Env', defaultTags: '天气,环境音,自然,weather,ambience' },
  human_crowd: { labelZh: '人群生理', labelEn: 'Human & Crowd', defaultTags: '人群,掌声,心跳,human,crowd' },
  cinematic_transition: { labelZh: '悬疑转场', labelEn: 'Cinematic & Trans', defaultTags: '转场,悬疑重音,卡点,transition,cinematic' },
}

export interface CuratedSfxSeed {
  slug: string
  title: string
  category: keyof typeof SFX_CATEGORIES
  tags: string
  url: string
  maxDurationSec?: number
}

const WM = 'https://upload.wikimedia.org/wikipedia/commons'

/** 36 首已核验 200 OK 的免费短剧高频真实拟音与转场音效（Wikimedia Commons / Gravity Sound） */
export const CURATED_SHORT_DRAMA_SFX: CuratedSfxSeed[] = [
  // action_impact (8)
  {
    slug: 'slap-smack',
    title: '清脆巴掌 · 耳光抽击',
    category: 'action_impact',
    tags: '耳光,巴掌,打脸,扇耳光,清脆抽击,拍击,slap,smack',
    url: `${WM}/5/5d/Smack_stick_once_3_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'hard-punch',
    title: '沉闷重拳 · 肢体打击',
    category: 'action_impact',
    tags: '重拳,挥拳,殴打,打斗,肉搏,闷击,punch,hit,fight',
    url: `${WM}/8/8f/Hard_Punch_Gut_%28Gravity_Sound%29.mp3`,
  },
  {
    slug: 'heavy-kick',
    title: '破门重踹 · 猛烈踢击',
    category: 'action_impact',
    tags: '踹门,踢翻,猛踹,重踢,撞击,kick,boot',
    url: `${WM}/5/53/Kick_5_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'glass-break',
    title: '摔杯碎裂 · 玻璃破碎',
    category: 'action_impact',
    tags: '玻璃破碎,摔杯子,砸碎,碎裂,瓷器摔碎,glass,shatter,break',
    url: `${WM}/6/6f/Glass_breaking_2_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'water-splash',
    title: '当面泼水 · 水花飞溅',
    category: 'action_impact',
    tags: '泼水,落水,水花,泼酒,泼茶,splash,water',
    url: `${WM}/8/83/Bathtub_water_splashes.ogg`,
    maxDurationSec: 4.5,
  },
  {
    slug: 'sword-draw',
    title: '寒光出鞘 · 拔剑刀鸣',
    category: 'action_impact',
    tags: '拔剑,出鞘,亮剑,刀鸣,匕首,寒光,sword,blade,draw',
    url: `${WM}/5/57/Sword_6_%28Gravity_Sound%29.mp3`,
  },
  {
    slug: 'sword-clash',
    title: '刀剑交锋 · 兵器碰撞',
    category: 'action_impact',
    tags: '刀剑碰撞,兵器交锋,拼刀,金属撞击,武侠打斗,clash,metal',
    url: `${WM}/9/9a/Sword_Clash_5_%28Gravity_Sound%29.mp3`,
  },
  {
    slug: 'item-drop',
    title: '失手坠落 · 物品落地',
    category: 'action_impact',
    tags: '掉落,落地,失手滑落,摔落,物件坠地,drop,fall',
    url: `${WM}/9/92/Dropping_item_12_%28Gravity_Sound%29.wav`,
  },
  // foley_life (10)
  {
    slug: 'door-slam',
    title: '愤然摔门 · 重门砰响',
    category: 'foley_life',
    tags: '摔门,砰地关门,重重关门,怒摔房门,door slam,bang',
    url: `${WM}/d/d2/Slam_closet_door_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'door-creak',
    title: '推门而入 · 门轴转动',
    category: 'foley_life',
    tags: '推门,开门,门轴转动,门把手,吱呀开门,door open,creak,hinge',
    url: `${WM}/7/74/Door_handle_creaking.ogg`,
    maxDurationSec: 4.0,
  },
  {
    slug: 'door-knock',
    title: '急促敲门 · 叩响房门',
    category: 'foley_life',
    tags: '敲门,叩门,拍门,门外敲击,knock,door',
    url: `${WM}/2/28/Knock_on_door.wav`,
    maxDurationSec: 4.0,
  },
  {
    slug: 'door-lock',
    title: '咔哒反锁 · 门锁转动',
    category: 'foley_life',
    tags: '反锁,开锁,钥匙,门锁咔哒,囚禁锁门,lock,key,latch',
    url: `${WM}/8/88/Tight_door_lock_2_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'footsteps-walk',
    title: '清晰脚步 · 踏步逼近',
    category: 'foley_life',
    tags: '脚步,皮鞋踏步,走路声,脚步回响,踏台阶,footsteps,walk,step',
    url: `${WM}/f/f7/Footstep_on_Gravel_%28Gravity_Sound%29.mp3`,
  },
  {
    slug: 'walk-leaves',
    title: '夜行草木 · 踩叶潜行',
    category: 'foley_life',
    tags: '草地脚步,落叶脚步,树林夜行,跟踪脚步,leaves,forest walk',
    url: `${WM}/a/a3/Walking_through_leaves_%28Gravity_Sound%29.wav`,
    maxDurationSec: 5.0,
  },
  {
    slug: 'chair-drag',
    title: '猛然起身 · 座椅挪动',
    category: 'foley_life',
    tags: '座椅翻动,拉椅子,拍案而起,挪动桌椅,摩擦,chair,seat',
    url: `${WM}/3/37/Drag_chair_2_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'open-drawer',
    title: '拉开抽屉 · 翻找文件',
    category: 'foley_life',
    tags: '拉抽屉,翻抽屉,取合同,找证据,drawer,cabinet',
    url: `${WM}/d/d7/Open_drawer_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'glass-clink',
    title: '晚宴碰杯 · 酒杯轻碰',
    category: 'foley_life',
    tags: '碰杯,敬酒,高脚杯,酒会清脆玻璃声,toast,clink,wine glass',
    url: `${WM}/c/c8/Flick_a_glass_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'pill-bottle',
    title: '药瓶摇晃 · 倒药吞服',
    category: 'foley_life',
    tags: '药瓶,吃药,药片摇晃,病房拿药,pills,medicine,bottle',
    url: `${WM}/b/b9/Pill_bottle_rattle_3_%28Gravity_Sound%29.wav`,
  },
  // digital_office (7)
  {
    slug: 'notification-ding',
    title: '短信弹窗 · 消息提示音',
    category: 'digital_office',
    tags: '短信提示音,消息提示,微信提示,手机弹窗,叮咚,转账到账音,notification,message,ding',
    url: `${WM}/a/a3/Notification_4_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'alarm-buzz',
    title: '手机震动 · 紧急嗡鸣',
    category: 'digital_office',
    tags: '手机震动,震动嗡鸣,紧急警报,来电震动,警铃,vibrate,buzz,alarm',
    url: `${WM}/9/93/Alarm_2_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'phone-ring',
    title: '来电铃声 · 电话呼叫',
    category: 'digital_office',
    tags: '电话铃声,手机响铃,来电呼叫,座机响,phone ring,calling',
    url: `${WM}/a/a6/Australia_ringing_tone.ogg`,
    maxDurationSec: 5.0,
  },
  {
    slug: 'screen-tap',
    title: '屏幕点击 · 指尖触控',
    category: 'digital_office',
    tags: '屏幕点击,手机触控,刷新页面,点击按钮,发消息点击,tap,click,touch',
    url: `${WM}/2/20/Selection_3_%28Gravity_Sound%29.wav`,
  },
  {
    slug: 'keyboard-typing',
    title: '键盘飞敲 · 办公打字',
    category: 'digital_office',
    tags: '键盘打字,敲键盘,写代码,办公输入,查资料,keyboard,typing',
    url: `${WM}/6/67/Laptop_keyboard.ogg`,
    maxDurationSec: 6.0,
  },
  {
    slug: 'camera-shutter',
    title: '相机快门 · 抓拍取证',
    category: 'digital_office',
    tags: '相机快门,拍照,偷拍取证,闪光灯咔嚓,记者围拍,camera,shutter,photo',
    url: `${WM}/8/88/Canon_T50_shutter_noise.ogg`,
    maxDurationSec: 3.5,
  },
  {
    slug: 'coins-cash',
    title: '金钱入账 · 金币叮当',
    category: 'digital_office',
    tags: '金币,收钱,打赏,巨款到账,硬币叮当,财富,coins,money,cash',
    url: `${WM}/a/ab/Coins_3_%28Gravity_Sound%29.mp3`,
  },
  // weather_env (5)
  {
    slug: 'thunder-storm',
    title: '惊雷炸响 · 暴雨霹雳',
    category: 'weather_env',
    tags: '雷声,炸雷,闪电,晴天霹雳,暴风雨,thunder,lightning,storm',
    url: `${WM}/a/ab/Rhumphries_-_rbh-thunder-storm.ogg`,
    maxDurationSec: 7.5,
  },
  {
    slug: 'rain-window',
    title: '夜雨敲窗 · 凄冷雨声',
    category: 'weather_env',
    tags: '雨声,暴雨,夜雨敲窗,狂风暴雨,淋雨,rain,downpour,window',
    url: `${WM}/4/41/Rain_against_the_window.ogg`,
    maxDurationSec: 8.0,
  },
  {
    slug: 'river-water',
    title: '流水潺潺 · 河岸水声',
    category: 'weather_env',
    tags: '流水,河水,桥洞江边,溪流环境,river,stream,water',
    url: `${WM}/4/4c/River_flowing_%28Gravity_Sound%29.mp3`,
    maxDurationSec: 7.5,
  },
  {
    slug: 'fire-crackle',
    title: '烈焰燃烧 · 火场噼啪',
    category: 'weather_env',
    tags: '火焰,大火燃烧,火堆噼啪,火灾烧毁,fire,flame,burning',
    url: `${WM}/0/01/WWS_Fireoftheforge.ogg`,
    maxDurationSec: 7.0,
  },
  {
    slug: 'car-horn',
    title: '街头鸣笛 · 汽车喇叭',
    category: 'weather_env',
    tags: '汽车鸣笛,车喇叭,街头车辆,车祸惊险鸣笛,car horn,honk,traffic',
    url: `${WM}/c/cd/De-Honk.ogg`,
    maxDurationSec: 3.5,
  },
  // human_crowd (3)
  {
    slug: 'audience-applause',
    title: '全场掌声 · 热烈鼓掌',
    category: 'human_crowd',
    tags: '掌声,密集掌声,全场鼓掌,喝彩,典礼掌声,发布会鼓掌,applause,clapping',
    url: `${WM}/a/a3/Slow_starting_applause.ogg`,
    maxDurationSec: 7.0,
  },
  {
    slug: 'crowd-ambience',
    title: '人群嘈杂 · 大厅环境音',
    category: 'human_crowd',
    tags: '人群嘈杂,议论纷纷,商场大厅,远处人声,宴会喧闹,crowd,murmur,hall',
    url: `${WM}/f/fd/1_minute_at_the_alexa_mall_in_berlin.ogg`,
    maxDurationSec: 8.0,
  },
  {
    slug: 'heartbeat-fast',
    title: '心跳加速 · 窒息紧张',
    category: 'human_crowd',
    tags: '心跳,心跳加速,紧张窒息,心动砰砰,恐惧心跳,heartbeat,pulse',
    url: `${WM}/9/9b/Heartbeat_speedsup.wav`,
    maxDurationSec: 6.0,
  },
  // cinematic_transition (3)
  {
    slug: 'dramatic-hit',
    title: '震惊重音 · 反转卡点冲击',
    category: 'cinematic_transition',
    tags: '震惊重音,悬疑卡点,瞳孔地震,身份揭晓重音,反转冲击,boom,impact,dramatic hit',
    url: `${WM}/d/d3/Dramatic_chords_%28Gravity_Sound%29.wav`,
    maxDurationSec: 4.5,
  },
  {
    slug: 'clock-ticking',
    title: '钟表滴答 · 紧迫时间流逝',
    category: 'cinematic_transition',
    tags: '钟表滴答,秒针走动,时间流逝,深夜寂静滴答,倒计时,clock,ticking,timer',
    url: `${WM}/9/95/LA2_kitchen_clock.ogg`,
    maxDurationSec: 7.0,
  },
  {
    slug: 'fade-transition',
    title: '闪回转场 · 记忆呼啸',
    category: 'cinematic_transition',
    tags: '转场,闪回,回忆呼啸,嗖声切换,whoosh,transition,flashback',
    url: `${WM}/3/30/Fade_%28Gravity_Sound%29.mp3`,
  },
]

const AUTO_TAG_RULES: Array<{ re: RegExp; category: keyof typeof SFX_CATEGORIES; tags: string[] }> = [
  { re: /耳光|巴掌|打脸|扇脸|slap|smack/i, category: 'action_impact', tags: ['耳光', '巴掌', '打脸', '抽击', 'slap'] },
  { re: /拳|殴打|打斗|击打|punch|hit|fight/i, category: 'action_impact', tags: ['重拳', '打斗', '打击', 'punch'] },
  { re: /踹|踢|kick/i, category: 'action_impact', tags: ['踹门', '踢击', '撞击', 'kick'] },
  { re: /玻璃|摔杯|碎裂|shatter|glass.?break/i, category: 'action_impact', tags: ['玻璃破碎', '摔杯子', '碎裂', 'glass'] },
  { re: /泼水|泼酒|落水|水花|splash/i, category: 'action_impact', tags: ['泼水', '水花', 'splash'] },
  { re: /剑|刀|出鞘|兵器|sword|blade|clash/i, category: 'action_impact', tags: ['拔剑', '刀鸣', '兵器碰撞', 'sword'] },
  { re: /掉落|坠落|摔落|drop|fall/i, category: 'action_impact', tags: ['掉落', '落地', 'drop'] },
  { re: /摔门|关门|door.?slam|slam/i, category: 'foley_life', tags: ['摔门', '重门砰响', 'door slam'] },
  { re: /推门|开门|门轴|creak|door.?open|hinge/i, category: 'foley_life', tags: ['推门', '开门', '门轴转动', 'door open'] },
  { re: /敲门|叩门|拍门|knock/i, category: 'foley_life', tags: ['敲门', '叩门', 'knock'] },
  { re: /门锁|反锁|开锁|钥匙|lock|key/i, category: 'foley_life', tags: ['反锁', '门锁', '钥匙', 'lock'] },
  { re: /脚步|皮鞋|踏步|走路|footstep|step|walk/i, category: 'foley_life', tags: ['脚步', '走路声', '踏步', 'footsteps'] },
  { re: /椅|桌|chair|seat/i, category: 'foley_life', tags: ['座椅翻动', '挪动桌椅', 'chair'] },
  { re: /抽屉|drawer/i, category: 'foley_life', tags: ['拉抽屉', '翻找文件', 'drawer'] },
  { re: /碰杯|敬酒|酒杯|clink|toast/i, category: 'foley_life', tags: ['碰杯', '敬酒', '酒杯', 'clink'] },
  { re: /药瓶|吃药|pill|medicine/i, category: 'foley_life', tags: ['药瓶', '吃药', 'pills'] },
  { re: /短信|微信|消息|提示音|通知|叮咚|notif|ding|chime/i, category: 'digital_office', tags: ['短信提示音', '消息提示', '微信', 'notification'] },
  { re: /震动|警报|警铃|vibrate|buzz|alarm/i, category: 'digital_office', tags: ['手机震动', '嗡鸣', '警报', 'vibrate'] },
  { re: /电话|来电|响铃|phone.?ring|ringtone/i, category: 'digital_office', tags: ['电话铃声', '来电呼叫', 'phone ring'] },
  { re: /点击|触控|屏幕|tap|click/i, category: 'digital_office', tags: ['屏幕点击', '触控', 'click'] },
  { re: /键盘|打字|keyboard|typing/i, category: 'digital_office', tags: ['键盘打字', '办公输入', 'keyboard'] },
  { re: /快门|拍照|相机|shutter|camera/i, category: 'digital_office', tags: ['相机快门', '抓拍取证', 'camera'] },
  { re: /金币|硬币|收银|金钱|到账|coin|cash|money/i, category: 'digital_office', tags: ['金币入账', '硬币叮当', 'coins'] },
  { re: /雷|闪电|霹雳|thunder|lightning/i, category: 'weather_env', tags: ['雷声', '炸雷', '闪电', 'thunder'] },
  { re: /雨|暴雨|rain|downpour/i, category: 'weather_env', tags: ['雨声', '暴雨', '夜雨', 'rain'] },
  { re: /水声|流水|河水|江边|river|stream/i, category: 'weather_env', tags: ['流水', '河水', 'river'] },
  { re: /火|燃烧|噼啪|fire|flame/i, category: 'weather_env', tags: ['火焰', '燃烧', 'fire'] },
  { re: /鸣笛|喇叭|刹车|汽车|horn|honk|car|brake/i, category: 'weather_env', tags: ['汽车鸣笛', '车喇叭', 'car horn'] },
  { re: /掌声|鼓掌|喝彩|applause|clap/i, category: 'human_crowd', tags: ['掌声', '全场鼓掌', '喝彩', 'applause'] },
  { re: /人群|嘈杂|议论|人声|喧闹|crowd|murmur/i, category: 'human_crowd', tags: ['人群嘈杂', '议论纷纷', 'crowd'] },
  { re: /心跳|脉搏|heartbeat|pulse/i, category: 'human_crowd', tags: ['心跳加速', '紧张窒息', 'heartbeat'] },
  { re: /重音|冲击|震惊|反转|boom|dramatic|hit|riser/i, category: 'cinematic_transition', tags: ['震惊重音', '悬疑卡点', '反转冲击', 'boom'] },
  { re: /钟表|滴答|秒针|倒计时|clock|tick|countdown/i, category: 'cinematic_transition', tags: ['钟表滴答', '倒计时', 'clock'] },
  { re: /转场|闪回|呼啸|嗖|whoosh|swoosh|fade|transition/i, category: 'cinematic_transition', tags: ['闪回转场', '呼啸切换', 'whoosh'] },
]

/** 根据文件名、标题或描述智能推断音效分类并自动生成中英双语标签 */
export function inferSfxMetaFromText(text: string): { category: keyof typeof SFX_CATEGORIES; tags: string } {
  const s = String(text || '').trim()
  const collectedTags = new Set<string>()
  let matchedCategory: keyof typeof SFX_CATEGORIES | null = null

  for (const rule of AUTO_TAG_RULES) {
    if (rule.re.test(s)) {
      if (!matchedCategory) matchedCategory = rule.category
      for (const tg of rule.tags) collectedTags.add(tg)
    }
  }

  const category = matchedCategory || 'foley_life'
  if (collectedTags.size === 0) {
    for (const tg of SFX_CATEGORIES[category].defaultTags.split(',')) {
      if (tg.trim()) collectedTags.add(tg.trim())
    }
  }
  return { category, tags: Array.from(collectedTags).join(',') }
}

async function probeValidSfxDuration(absPath: string): Promise<number> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffprobe) return 2.0
  return await new Promise<number>((resolve, reject) => {
    ffmpeg.ffprobe(absPath, (err, md) => {
      if (err || !md) return reject(new Error(`无效音效文件: ${err?.message || 'ffprobe failed'}`))
      const hasAudio = Array.isArray(md.streams) && md.streams.some((s: any) => s?.codec_type === 'audio')
      const duration = Number(md?.format?.duration)
      if (!hasAudio || !Number.isFinite(duration) || duration <= 0.05) {
        return reject(new Error('文件不包含有效音频流'))
      }
      resolve(Math.round(duration * 100) / 100)
    })
  })
}

async function transcodeSfxToMp3(srcPath: string, destPath: string, maxDurationSec?: number): Promise<number> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg) {
    await fsp.copyFile(srcPath, destPath)
    return await probeValidSfxDuration(destPath)
  }
  const origDur = await probeValidSfxDuration(srcPath)
  const cap = maxDurationSec && origDur > maxDurationSec ? maxDurationSec : null

  await new Promise<void>((resolve, reject) => {
    const cmd = ffmpeg(srcPath)
      .noVideo()
      .audioFrequency(48000)
      .audioChannels(2)
      .audioCodec('libmp3lame')
      .audioBitrate('128k')
    if (cap) {
      const fadeOutDur = Math.min(0.4, cap / 4)
      const fadeOutSt = Math.max(0, cap - fadeOutDur)
      cmd.duration(cap).audioFilters(`afade=t=out:st=${fadeOutSt.toFixed(3)}:d=${fadeOutDur.toFixed(3)}`)
    }
    cmd.output(destPath).on('end', () => resolve()).on('error', reject).run()
  })
  return await probeValidSfxDuration(destPath)
}

async function fetchBufferWithRetry(url: string, maxAttempts = 3): Promise<Buffer> {
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'TuotuDramaStudio/1.0 (https://localhost)' },
        signal: AbortSignal.timeout(45_000),
      })
      if (resp.status === 429 && attempt < maxAttempts) {
        const retryAfter = Number(resp.headers.get('retry-after')) || 0
        await new Promise(r => setTimeout(r, Math.max(2000 * attempt, retryAfter * 1000)))
        continue
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length < 1000) throw new Error(`音频字节过小 (${buf.length} bytes)`)
      return buf
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 1200 * attempt))
    }
  }
  throw lastErr || new Error(`下载失败: ${url}`)
}

export async function listSfxTracks() {
  return db.select().from(schema.sfxTracks).orderBy(desc(schema.sfxTracks.id))
}

/** 启动离线装载：将仓库/安装包内置的短剧音效复制到本地存储并幂等入库（零网络请求） */
export async function ensureBundledSfxTracks(): Promise<{ seeded: number; copied: number }> {
  const curatedDir = path.join(STORAGE_ROOT, 'sfx', 'curated')
  await fsp.mkdir(curatedDir, { recursive: true })

  const existingRows = await db.select().from(schema.sfxTracks)
  const existingByUrl = new Map(existingRows.map(r => [r.audioUrl, r]))

  let seeded = 0
  let copied = 0
  for (const item of CURATED_SHORT_DRAMA_SFX) {
    const bundledPath = resolveBundledCuratedMediaFile('sfx', item.slug)
    if (!bundledPath) continue

    const relUrl = `static/sfx/curated/${item.slug}.mp3`
    const absPath = path.join(DATA_ROOT, relUrl)
    const fileOk = fs.existsSync(absPath) && fs.statSync(absPath).size > 1500
    if (!fileOk) {
      await fsp.copyFile(bundledPath, absPath)
      copied++
    }
    if (!existingByUrl.has(relUrl)) {
      const ts = now()
      const durationSec = getBundledCuratedDurationSec('sfx', item.slug, 2)
      await db.insert(schema.sfxTracks).values({
        title: item.title,
        category: item.category,
        tags: item.tags,
        durationSec,
        audioUrl: relUrl,
        source: 'curated',
        createdAt: ts,
        updatedAt: ts,
      })
      seeded++
    }
  }
  return { seeded, copied }
}

export async function syncCuratedShortDramaSfx(options: { onlyMissing?: boolean; slugs?: string[] } = {}) {
  const onlyMissing = options.onlyMissing !== false
  const slugFilter = options.slugs?.length ? new Set(options.slugs) : null
  const targets = slugFilter
    ? CURATED_SHORT_DRAMA_SFX.filter(item => slugFilter.has(item.slug))
    : CURATED_SHORT_DRAMA_SFX

  const curatedDir = path.join(STORAGE_ROOT, 'sfx', 'curated')
  await fsp.mkdir(curatedDir, { recursive: true })

  const existingRows = await listSfxTracks()
  const existingByUrl = new Map(existingRows.map(r => [r.audioUrl, r]))

  const pending: CuratedSfxSeed[] = []
  const skipped: string[] = []
  for (const item of targets) {
    const relUrl = `static/sfx/curated/${item.slug}.mp3`
    const absPath = path.join(DATA_ROOT, relUrl)
    const existing = existingByUrl.get(relUrl)
    const fileOk = fs.existsSync(absPath) && fs.statSync(absPath).size > 1500
    if (onlyMissing && existing && fileOk) {
      skipped.push(item.slug)
    } else {
      pending.push(item)
    }
  }

  const downloaded: Array<{ item: CuratedSfxSeed; relUrl: string; durationSec: number }> = []
  const errors: Array<{ slug: string; title: string; url: string; error: string }> = []

  const CONCURRENCY = 1
  let cursor = 0
  const workers = Array.from({ length: Math.min(CONCURRENCY, pending.length) }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= pending.length) break
      if (idx > 0) await new Promise(r => setTimeout(r, 650))
      const item = pending[idx]
      const relUrl = `static/sfx/curated/${item.slug}.mp3`
      const absPath = path.join(DATA_ROOT, relUrl)
      const ext = path.extname(new URL(item.url).pathname).toLowerCase() || '.wav'
      const rawTmp = path.join(curatedDir, `.raw-${item.slug}-${uuid()}${ext}`)
      const mp3Tmp = path.join(curatedDir, `.mp3-${item.slug}-${uuid()}.mp3`)
      try {
        const bundledPath = resolveBundledCuratedMediaFile('sfx', item.slug)
        if (bundledPath) {
          await fsp.copyFile(bundledPath, absPath)
          const durationSec = getBundledCuratedDurationSec('sfx', item.slug, 2)
          downloaded.push({ item, relUrl, durationSec })
          logTaskProgress('SFXLibrary', 'curated-bundled', { slug: item.slug, category: item.category, durationSec })
          continue
        }
        const buf = await fetchBufferWithRetry(item.url, 2)
        await fsp.writeFile(rawTmp, buf)
        const durationSec = await transcodeSfxToMp3(rawTmp, mp3Tmp, item.maxDurationSec)
        await fsp.rename(mp3Tmp, absPath)
        downloaded.push({ item, relUrl, durationSec })
        logTaskProgress('SFXLibrary', 'curated-synced', { slug: item.slug, category: item.category, durationSec })
      } catch (err: any) {
        const msg = String(err?.message || err)
        logTaskWarn('SFXLibrary', 'curated-sync-failed', { slug: item.slug, url: item.url, error: msg })
        errors.push({ slug: item.slug, title: item.title, url: item.url, error: msg })
      } finally {
        await fsp.unlink(rawTmp).catch(() => {})
        await fsp.unlink(mp3Tmp).catch(() => {})
      }
    }
  })
  await Promise.all(workers)

  const added: any[] = []
  for (const { item, relUrl, durationSec } of downloaded) {
    const existing = existingByUrl.get(relUrl)
    const ts = now()
    if (existing) {
      await db.update(schema.sfxTracks)
        .set({ title: item.title, category: item.category, tags: item.tags, durationSec, source: 'curated', updatedAt: ts })
        .where(eq(schema.sfxTracks.id, existing.id))
      const [row] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, existing.id))
      added.push(row)
    } else {
      const res = await db.insert(schema.sfxTracks).values({
        title: item.title,
        category: item.category,
        tags: item.tags,
        durationSec,
        audioUrl: relUrl,
        source: 'curated',
        createdAt: ts,
        updatedAt: ts,
      })
      const id = getInsertId(res)
      const [row] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
      added.push(row)
    }
  }

  const tracks = await listSfxTracks()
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

export async function uploadSfxTrack(file: unknown, meta: { title?: string; category?: string; tags?: string }) {
  const saved = await saveAudioUpload(file)
  const absPath = path.join(DATA_ROOT, saved.path)
  let durationSec = 2.0
  try {
    durationSec = await probeValidSfxDuration(absPath)
  } catch (err) {
    await fsp.unlink(absPath).catch(() => {})
    throw err instanceof AudioUploadError ? err : new AudioUploadError((err as Error)?.message || '无效音效文件')
  }

  const title = (meta.title || saved.name.replace(/\.[^.]+$/, '') || '自定义音效').trim()
  const inferred = inferSfxMetaFromText(`${title} ${meta.tags || ''} ${saved.name}`)
  const rawCat = (meta.category || '').trim()
  const category = (!rawCat || rawCat === 'auto') ? inferred.category : rawCat
  const mergedTags = Array.from(new Set(
    `${meta.tags || ''},${inferred.tags}`.split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean),
  )).join(',')

  const ts = now()
  const res = await db.insert(schema.sfxTracks).values({
    title,
    category,
    tags: mergedTags,
    durationSec,
    audioUrl: saved.path,
    source: 'upload',
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
  return createdRow
}

export async function importLocalSfxFile(params: { filePath: string; title?: string; category?: string; tags?: string }) {
  const absSrc = path.resolve(String(params.filePath || '').trim())
  if (!absSrc || !fs.existsSync(absSrc)) throw new AudioUploadError(`本地音效文件不存在：${absSrc}`)
  const stat = await fsp.stat(absSrc)
  if (!stat.isFile()) throw new AudioUploadError(`路径不是文件：${absSrc}`)
  if (stat.size < 256) throw new AudioUploadError('音效文件为空或过小')
  if (stat.size > AUDIO_MAX_BYTES) throw new AudioUploadError('音效文件大小不能超过 20MB')

  const ext = path.extname(absSrc).toLowerCase()
  if (!VALID_AUDIO_EXTS.has(ext)) throw new AudioUploadError('仅支持 .mp3/.wav/.m4a/.aac 格式的音频文件')

  const durationSec = await probeValidSfxDuration(absSrc)
  const destDir = path.join(STORAGE_ROOT, 'sfx', 'uploads')
  await fsp.mkdir(destDir, { recursive: true })
  const filename = `${uuid()}${ext}`
  const relUrl = `static/sfx/uploads/${filename}`
  await fsp.copyFile(absSrc, path.join(DATA_ROOT, relUrl))

  const baseName = path.basename(absSrc, ext)
  const title = (params.title || baseName || '本地音效').trim()
  const inferred = inferSfxMetaFromText(`${title} ${params.tags || ''} ${baseName}`)
  const rawCat = (params.category || '').trim()
  const category = (!rawCat || rawCat === 'auto') ? inferred.category : rawCat
  const mergedTags = Array.from(new Set(
    `${params.tags || ''},${inferred.tags}`.split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean),
  )).join(',')

  const ts = now()
  const res = await db.insert(schema.sfxTracks).values({
    title,
    category,
    tags: mergedTags,
    durationSec,
    audioUrl: relUrl,
    source: 'upload',
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
  return createdRow
}

export async function updateSfxTrack(id: number, patch: { title?: string; category?: string; tags?: string }) {
  const [existing] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
  if (!existing) throw new Error(`音效 #${id} 不存在`)
  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof patch.title === 'string' && patch.title.trim()) updates.title = patch.title.trim()
  if (typeof patch.category === 'string' && patch.category.trim()) updates.category = patch.category.trim()
  if (typeof patch.tags === 'string') updates.tags = patch.tags.trim()
  await db.update(schema.sfxTracks).set(updates).where(eq(schema.sfxTracks.id, id))
  const [updated] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
  return updated
}

export async function deleteSfxTrack(id: number) {
  const [existing] = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
  if (!existing) throw new Error(`音效 #${id} 不存在`)
  await db.delete(schema.sfxTracks).where(eq(schema.sfxTracks.id, id))
  const remaining = await db.select().from(schema.sfxTracks).where(eq(schema.sfxTracks.audioUrl, existing.audioUrl))
  if (
    remaining.length === 0
    && (existing.audioUrl.startsWith('static/sfx/') || existing.audioUrl.startsWith('static/uploads/'))
  ) {
    await fsp.unlink(path.join(DATA_ROOT, existing.audioUrl)).catch(() => {})
  }
  return { deleted_id: id, title: existing.title }
}

export interface SfxTrackCandidate {
  id: number
  title: string
  category: string
  tags?: string | null
  durationSec?: number | null
  audioUrl: string
  source: string
}

function tokenizeSfxTags(track: SfxTrackCandidate): string[] {
  return Array.from(new Set(
    `${track.tags || ''},${track.title || ''}`
      .split(/[,，、;；·\s/()（）|]+/u)
      .map(s => s.trim().toLowerCase())
      .filter(s => s.length >= 2),
  ))
}

/** 根据分镜 sound_effect（高权重）与动作描述，从音效库中精准匹配单镜最佳音效 */
export function selectBestSfxTrack<T extends SfxTrackCandidate>(
  tracks: T[],
  criteria: { soundEffect?: string | null; actionText?: string | null },
): { track: T; score: number } | null {
  if (!tracks.length) return null
  const sfxLower = String(criteria.soundEffect || '').toLowerCase()
  const actLower = String(criteria.actionText || '').toLowerCase()
  if (!sfxLower && !actLower) return null

  let best: T | null = null
  let bestScore = 0

  for (const track of tracks) {
    let score = 0
    const tokens = tokenizeSfxTags(track)
    let sfxHits = 0
    let actHits = 0
    for (const tok of tokens) {
      if (sfxLower && sfxLower.includes(tok)) {
        sfxHits++
      } else if (actLower && actLower.includes(tok)) {
        actHits++
      }
    }
    score += Math.min(sfxHits, 4) * 18
    score += Math.min(actHits, 3) * 6
    if (track.source === 'upload' && score > 0) score += 2

    if (score > bestScore) {
      bestScore = score
      best = track
    }
  }

  // 高置信门槛：至少在 sound_effect 命中 1 个具体音效词（>=18）或在动作描述命中 3 个强相关词
  if (!best || bestScore < 18) return null
  return { track: best, score: bestScore }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/** 为整集时间线的各分镜智能自动匹配并生成音效轨片段（TimelineSfxClip[]） */
export function buildAutoSfxClipsForTimeline(
  storyboards: Array<{ id: number; soundEffect?: string | null; description?: string | null; result?: string | null }>,
  videoClips: TimelineVideoClip[],
  sfxLibrary: SfxTrackCandidate[],
): TimelineSfxClip[] {
  if (!sfxLibrary.length || !videoClips.length) return []
  const sbById = new Map(storyboards.map(s => [s.id, s]))
  const out: TimelineSfxClip[] = []
  let seq = 1

  for (const clip of videoClips) {
    const sb = sbById.get(clip.storyboardId)
    if (!sb) continue
    const match = selectBestSfxTrack(sfxLibrary, {
      soundEffect: sb.soundEffect,
      actionText: `${sb.result || ''} ${sb.description || ''}`,
    })
    if (!match) continue

    const clipDur = Math.max(0.4, clip.timelineEndSec - clip.timelineStartSec)
    const track = match.track
    const isAmbient = track.category === 'weather_env' || track.category === 'human_crowd'
    const rawDur = Math.max(0.4, Number(track.durationSec) || 2.0)
    const maxLen = isAmbient ? Math.min(clipDur, 6.0) : Math.min(clipDur - 0.1, 4.0)
    const effDur = Math.max(0.35, Math.min(rawDur, maxLen))
    const offsetInClip = isAmbient ? 0 : Math.min(0.25, Math.max(0, clipDur - effDur))
    const startSec = round3(clip.timelineStartSec + offsetInClip)
    const endSec = round3(Math.min(clip.timelineEndSec, startSec + effDur))
    if (endSec - startSec < 0.25) continue

    out.push({
      id: `sfx-${seq++}`,
      sfxId: track.id,
      title: track.title,
      category: track.category,
      audioUrl: track.audioUrl,
      timelineStartSec: startSec,
      timelineEndSec: endSec,
      sourceOffsetSec: 0,
      volume: isAmbient ? 0.22 : 0.38,
      fadeInSec: isAmbient ? 0.25 : 0.04,
      fadeOutSec: isAmbient ? 0.4 : 0.22,
    })
  }

  return out
}
