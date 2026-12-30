/**
 * SQLite 启动建表 DDL + 种子数据（自 mysql-schema.ts 翻译）
 * - AUTO_INCREMENT → AUTOINCREMENT；删除 ENGINE/CHARSET；TINYINT(1) → INTEGER
 * - MySQL 内联 INDEX 拆为独立 CREATE INDEX IF NOT EXISTS
 * - 种子语句去掉 FROM DUAL（SQLite 非法），幂等语义（WHERE NOT EXISTS）保留
 */
import type Database from 'better-sqlite3'

export const sqliteSchemaStatements = [
  `CREATE TABLE IF NOT EXISTS dramas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    genre TEXT,
    style TEXT DEFAULT '3d',
    aspect_ratio TEXT DEFAULT '16:9',
    total_episodes INTEGER DEFAULT 1,
    total_duration INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    thumbnail TEXT,
    tags TEXT,
    metadata TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER NOT NULL,
    episode_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT,
    script_content TEXT,
    description TEXT,
    duration INTEGER DEFAULT 0,
    status TEXT DEFAULT 'draft',
    video_url TEXT,
    thumbnail TEXT,
    image_config_id INTEGER,
    video_config_id INTEGER,
    resolution TEXT DEFAULT '720p',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    role TEXT,
    description TEXT,
    appearance TEXT,
    styling TEXT,
    final_prompt TEXT,
    personality TEXT,
    image_url TEXT,
    voice_audio_url TEXT,
    voice_audio_name TEXT,
    reference_images TEXT,
    seed_value TEXT,
    sort_order INTEGER,
    local_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS character_stylings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER NOT NULL,
    character_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    styling TEXT,
    final_prompt TEXT,
    image_url TEXT,
    local_path TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_character_stylings_character_id ON character_stylings (character_id)`,
  `CREATE INDEX IF NOT EXISTS idx_character_stylings_drama_id ON character_stylings (drama_id)`,

  `CREATE TABLE IF NOT EXISTS scenes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER NOT NULL,
    episode_id INTEGER,
    location TEXT NOT NULL,
    time TEXT NOT NULL,
    prompt TEXT NOT NULL,
    lighting TEXT,
    final_prompt TEXT,
    storyboard_count INTEGER DEFAULT 1,
    image_url TEXT,
    status TEXT DEFAULT 'pending',
    local_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS storyboards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL,
    scene_id INTEGER,
    storyboard_number INTEGER NOT NULL,
    title TEXT,
    location TEXT,
    time TEXT,
    shot_type TEXT,
    angle TEXT,
    movement TEXT,
    result TEXT,
    atmosphere TEXT,
    image_prompt TEXT,
    blocking_prompt TEXT,
    video_prompt TEXT,
    bgm_prompt TEXT,
    sound_effect TEXT,
    description TEXT,
    duration INTEGER DEFAULT 0,
    composed_image TEXT,
    blocking_image TEXT,
    staging_json TEXT,
    clay_video_url TEXT,
    clay_scene_json TEXT,
    first_frame_image TEXT,
    last_frame_image TEXT,
    reference_images TEXT,
    video_url TEXT,
    subtitle_url TEXT,
    composed_video_url TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS episode_characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL,
    character_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_episode_characters_episode_id ON episode_characters (episode_id)`,
  `CREATE INDEX IF NOT EXISTS idx_episode_characters_character_id ON episode_characters (character_id)`,

  `CREATE TABLE IF NOT EXISTS episode_scenes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL,
    scene_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_episode_scenes_episode_id ON episode_scenes (episode_id)`,
  `CREATE INDEX IF NOT EXISTS idx_episode_scenes_scene_id ON episode_scenes (scene_id)`,

  `CREATE TABLE IF NOT EXISTS episode_props (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL,
    prop_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_episode_props_episode_id ON episode_props (episode_id)`,
  `CREATE INDEX IF NOT EXISTS idx_episode_props_prop_id ON episode_props (prop_id)`,

  `CREATE TABLE IF NOT EXISTS storyboard_characters (
    storyboard_id INTEGER NOT NULL,
    character_id INTEGER NOT NULL,
    styling_id INTEGER,
    PRIMARY KEY (storyboard_id, character_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_storyboard_characters_character_id ON storyboard_characters (character_id)`,

  `CREATE TABLE IF NOT EXISTS storyboard_props (
    storyboard_id INTEGER NOT NULL,
    prop_id INTEGER NOT NULL,
    PRIMARY KEY (storyboard_id, prop_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_storyboard_props_prop_id ON storyboard_props (prop_id)`,

  `CREATE TABLE IF NOT EXISTS ai_service_configs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_type TEXT NOT NULL,
    provider TEXT,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    model TEXT,
    endpoint TEXT,
    query_endpoint TEXT,
    priority INTEGER DEFAULT 0,
    is_default INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    settings TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS ai_service_providers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    display_name TEXT,
    service_type TEXT NOT NULL,
    provider TEXT NOT NULL,
    default_url TEXT,
    preset_models TEXT,
    description TEXT,
    is_active INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS style_presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    prompt TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (value)
  )`,

  `CREATE TABLE IF NOT EXISTS sys_task (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    storyboard_id INTEGER,
    drama_id INTEGER,
    scene_id INTEGER,
    character_id INTEGER,
    styling_id INTEGER,
    prop_id INTEGER,
    provider TEXT,
    prompt TEXT,
    model TEXT,
    params TEXT,
    task_id TEXT,
    result_url TEXT,
    local_path TEXT,
    cost_info TEXT,
    status TEXT DEFAULT 'processing',
    error_msg TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sys_task_type ON sys_task (type)`,
  `CREATE INDEX IF NOT EXISTS idx_sys_task_drama_id ON sys_task (drama_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sys_task_storyboard_id ON sys_task (storyboard_id)`,

  `CREATE TABLE IF NOT EXISTS video_merges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER,
    drama_id INTEGER,
    title TEXT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    scenes TEXT,
    timeline_json TEXT,
    merged_url TEXT,
    duration INTEGER,
    task_id TEXT,
    error_msg TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS props (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    type TEXT,
    description TEXT,
    prompt TEXT,
    final_prompt TEXT,
    image_url TEXT,
    reference_images TEXT,
    local_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER,
    episode_id INTEGER,
    storyboard_id INTEGER,
    storyboard_num INTEGER,
    name TEXT,
    description TEXT,
    type TEXT,
    category TEXT,
    url TEXT,
    thumbnail_url TEXT,
    local_path TEXT,
    file_size INTEGER,
    mime_type TEXT,
    width INTEGER,
    height INTEGER,
    duration INTEGER,
    format TEXT,
    image_gen_id INTEGER,
    video_gen_id INTEGER,
    is_favorite INTEGER DEFAULT 0,
    view_count INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  // 应用级全局设置（key-value，如 AI 内容语言 content_language）
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 剧本与分镜版本快照表（AI 改写/重拆覆盖前自动备份，支持一键回滚）
  `CREATE TABLE IF NOT EXISTS episode_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drama_id INTEGER NOT NULL,
    episode_id INTEGER NOT NULL,
    snapshot_type TEXT NOT NULL,
    label TEXT,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_episode_snapshots_lookup ON episode_snapshots (episode_id, snapshot_type, id DESC)`,

  // 剧集智能精剪时间线（声明式 NLE EDL JSON + 审片报告）
  `CREATE TABLE IF NOT EXISTS episode_timelines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL UNIQUE,
    drama_id INTEGER NOT NULL,
    timeline_json TEXT NOT NULL,
    qa_report_json TEXT,
    subtitle_preset TEXT DEFAULT 'comic_cinema',
    burn_subtitles INTEGER DEFAULT 1,
    enable_ducking INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 情绪标签配乐库（内置免版权 / 用户上传 / AI 生成沉淀）
  `CREATE TABLE IF NOT EXISTS bgm_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    mood TEXT NOT NULL,
    tags TEXT,
    bpm INTEGER DEFAULT 90,
    duration_sec REAL DEFAULT 36,
    audio_url TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'builtin',
    prompt TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_bgm_tracks_mood ON bgm_tracks (mood, source)`,

  // 短剧常用音效库（精选免费真实拟音 + 用户上传智能打标）
  `CREATE TABLE IF NOT EXISTS sfx_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    tags TEXT,
    duration_sec REAL DEFAULT 2.0,
    audio_url TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'curated',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sfx_tracks_category ON sfx_tracks (category, source)`,

  // 跨剧复用角色音色库（精选免费参考音色 + 角色上传自动入库 + TTS 沉淀）
  `CREATE TABLE IF NOT EXISTS voice_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    gender TEXT NOT NULL DEFAULT 'neutral',
    language TEXT NOT NULL DEFAULT 'zh',
    tags TEXT,
    sample_text TEXT,
    duration_sec REAL DEFAULT 3.8,
    audio_url TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'curated',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_voice_tracks_meta ON voice_tracks (language, gender, source)`,

  // 全局导演 Agent 助手会话与消息表（支持跨剧集多会话持久化、三工作模式、待确认卡点与后台运行进度恢复）
  `CREATE TABLE IF NOT EXISTS assistant_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT '新对话',
    drama_id INTEGER,
    episode_id INTEGER,
    mode TEXT NOT NULL DEFAULT 'advisor',
    status TEXT NOT NULL DEFAULT 'idle',
    pending_checkpoint_json TEXT,
    active_run_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_assistant_sessions_drama_id ON assistant_sessions (drama_id, updated_at)`,

  `CREATE TABLE IF NOT EXISTS assistant_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    mode TEXT,
    page_context_json TEXT,
    cards_json TEXT,
    tool_calls_json TEXT,
    reasoning_text TEXT,
    cost_json TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_assistant_messages_session_id ON assistant_messages (session_id, id)`,

  // 替换工作室（Replace Studio）独立模块表
  `CREATE TABLE IF NOT EXISTS replace_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    project_type TEXT NOT NULL DEFAULT 'visual_replace',
    source_path TEXT,
    source_audio_path TEXT,
    poster_path TEXT,
    duration_sec REAL,
    fps REAL,
    width INTEGER,
    height INTEGER,
    aspect_ratio TEXT,
    has_audio INTEGER DEFAULT 0,
    settings_json TEXT,
    job_json TEXT,
    export_path TEXT,
    export_zip_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS replace_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_no INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL,
    source_path TEXT,
    source_audio_path TEXT,
    poster_path TEXT,
    duration_sec REAL,
    fps REAL,
    width INTEGER,
    height INTEGER,
    aspect_ratio TEXT,
    has_audio INTEGER DEFAULT 0,
    export_path TEXT,
    export_zip_path TEXT,
    subtitle_erase_json TEXT,
    glossary_json TEXT,
    audio_context_json TEXT,
    dubbed_audio_path TEXT,
    dry_vocal_path TEXT,
    bgm_audio_path TEXT,
    dub_cues_json TEXT,
    episode_genre_and_tone TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_episodes_project_no ON replace_episodes (project_id, episode_no)`,

  `CREATE TABLE IF NOT EXISTS replace_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_id INTEGER,
    idx INTEGER NOT NULL,
    start_sec REAL NOT NULL,
    end_sec REAL NOT NULL,
    clip_path TEXT,
    keyframe_path TEXT,
    scene_id INTEGER,
    scene_override_mode TEXT DEFAULT 'inherit',
    sub_shots_json TEXT,
    bindings_json TEXT,
    item_bindings_json TEXT,
    director_plan_json TEXT,
    opening_anchor_path TEXT,
    opening_anchor_task_id INTEGER,
    compiled_prompt_override TEXT,
    scene_groups_json TEXT,
    prompt_extra TEXT,
    skip_keyframe INTEGER DEFAULT 0,
    adopted_keyframe_take_id INTEGER,
    adopted_video_take_id INTEGER,
    selected INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_segments_project_idx ON replace_segments (project_id, idx)`,

  `CREATE TABLE IF NOT EXISTS replace_characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    thumb_path TEXT,
    original_appearance TEXT,
    default_orientation TEXT DEFAULT 'front',
    appearances_json TEXT,
    replace_enabled INTEGER DEFAULT 1,
    replace_mode TEXT DEFAULT 'replace_actor',
    target_image_path TEXT,
    target_description TEXT,
    target_origin TEXT,
    library_character_id INTEGER,
    cast_asset_id INTEGER,
    gender TEXT DEFAULT 'unknown',
    speaker_label TEXT,
    voice_audio_path TEXT,
    look_sheets_json TEXT,
    target_task_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_characters_project ON replace_characters (project_id)`,

  `CREATE TABLE IF NOT EXISTS replace_scenes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    thumb_path TEXT,
    source_wide_frame_path TEXT,
    original_description TEXT,
    replace_enabled INTEGER DEFAULT 1,
    target_image_path TEXT,
    target_description TEXT,
    target_origin TEXT,
    library_scene_id INTEGER,
    target_task_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_scenes_project ON replace_scenes (project_id)`,

  `CREATE TABLE IF NOT EXISTS replace_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    item_type TEXT NOT NULL DEFAULT 'prop',
    name TEXT NOT NULL,
    thumb_path TEXT,
    original_description TEXT,
    bound_character_id INTEGER,
    appearances_json TEXT,
    replace_enabled INTEGER DEFAULT 1,
    target_image_path TEXT,
    target_description TEXT,
    target_origin TEXT,
    library_item_id INTEGER,
    target_task_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_items_project ON replace_items (project_id, item_type)`,

  `CREATE TABLE IF NOT EXISTS replace_takes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_id INTEGER,
    segment_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    sys_task_id INTEGER,
    status TEXT NOT NULL DEFAULT 'queued',
    prompt TEXT,
    raw_path TEXT,
    normalized_path TEXT,
    actual_duration_sec REAL,
    duration_fix TEXT,
    cost_json TEXT,
    qa_json TEXT,
    error_msg TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_takes_segment_kind ON replace_takes (segment_id, kind, id)`,
  `CREATE INDEX IF NOT EXISTS idx_replace_takes_project_status ON replace_takes (project_id, status)`,

  `CREATE TABLE IF NOT EXISTS replace_dubs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_id INTEGER NOT NULL,
    target_language TEXT NOT NULL,
    language_label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    dialogue_enhancement TEXT DEFAULT 'medium',
    glossaries_json TEXT,
    cues_json TEXT,
    subtitle_mode TEXT NOT NULL DEFAULT 'target_only',
    subtitle_preset TEXT NOT NULL DEFAULT 'comic_cinema',
    subtitle_scale REAL NOT NULL DEFAULT 0.85,
    margin_v_pct REAL DEFAULT 15.5,
    dubbed_audio_path TEXT,
    seed_video_path TEXT,
    dubbed_video_path TEXT,
    source_srt_path TEXT,
    target_srt_path TEXT,
    ass_path TEXT,
    upstream_task_id TEXT,
    duration_ms INTEGER,
    error_msg TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replace_dubs_project_episode ON replace_dubs (project_id, episode_id)`,

  // 独立人物资产库（演职员表 / 选角阵容库）
  `CREATE TABLE IF NOT EXISTS cast_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_key TEXT UNIQUE,
    role TEXT NOT NULL DEFAULT '未分类',
    name TEXT NOT NULL,
    en_name TEXT DEFAULT '',
    series TEXT DEFAULT '通用',
    age_range TEXT DEFAULT '未知',
    gender TEXT DEFAULT '未知',
    variant_group TEXT DEFAULT '',
    variant_label TEXT DEFAULT '',
    tags_json TEXT DEFAULT '[]',
    appearance TEXT DEFAULT '',
    outfit TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    favorite INTEGER DEFAULT 0,
    headshot_pos TEXT DEFAULT '79% 18%',
    image_path TEXT NOT NULL,
    voice_audio_path TEXT,
    width INTEGER DEFAULT 0,
    height INTEGER DEFAULT 0,
    size_bytes INTEGER DEFAULT 0,
    ext TEXT DEFAULT 'PNG',
    source_abs_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cast_assets_role ON cast_assets (role, id)`,

  `CREATE TABLE IF NOT EXISTS cast_lineups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    asset_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 火山方舟私域素材库（Volcengine Ark Asset Library）远端资产映射与状态同步
  `CREATE TABLE IF NOT EXISTS volcengine_ark_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ark_asset_id TEXT NOT NULL UNIQUE,
    ark_group_id TEXT NOT NULL DEFAULT '',
    ark_group_name TEXT DEFAULT '',
    group_type TEXT NOT NULL DEFAULT 'AIGC',
    asset_type TEXT NOT NULL DEFAULT 'Image',
    name TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Processing',
    source_url TEXT DEFAULT '',
    remote_url TEXT DEFAULT '',
    error_code TEXT DEFAULT '',
    error_message TEXT DEFAULT '',
    cast_asset_id INTEGER,
    local_image_path TEXT DEFAULT '',
    image_sha256 TEXT DEFAULT '',
    project_name TEXT NOT NULL DEFAULT 'default',
    remote_created_at TEXT DEFAULT '',
    last_synced_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_volcengine_ark_assets_cast ON volcengine_ark_assets (cast_asset_id)`,
  `CREATE INDEX IF NOT EXISTS idx_volcengine_ark_assets_status ON volcengine_ark_assets (status)`,
  `CREATE INDEX IF NOT EXISTS idx_volcengine_ark_assets_local_path ON volcengine_ark_assets (local_image_path)`,

  `CREATE TABLE IF NOT EXISTS remake_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    target_language TEXT NOT NULL DEFAULT 'English',
    target_locale TEXT NOT NULL DEFAULT '欧美写实电影质感短剧',
    scene_style TEXT DEFAULT '',
    video_model TEXT NOT NULL DEFAULT 'happywan',
    director_model TEXT NOT NULL DEFAULT 'seed-2-2-turbo-261215',
    allow_privacy_fallback INTEGER NOT NULL DEFAULT 0,
    audio_strategy TEXT NOT NULL DEFAULT 'native_all',
    glossary_text TEXT DEFAULT '',
    director_memory_json TEXT,
    settings_json TEXT,
    job_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS remake_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_no INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL,
    source_video_path TEXT,
    poster_path TEXT,
    duration_sec REAL,
    width INTEGER,
    height INTEGER,
    fps REAL,
    aspect_ratio TEXT,
    dubbed_audio_path TEXT,
    dry_vocal_path TEXT,
    bgm_audio_path TEXT,
    dub_cues_json TEXT,
    episode_genre_and_tone TEXT,
    continuity_ledger_json TEXT,
    continuity_link_json TEXT,
    director_model_used TEXT,
    last_frame_path TEXT,
    export_path TEXT,
    export_srt_path TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_remake_episodes_project_no ON remake_episodes (project_id, episode_no)`,

  `CREATE TABLE IF NOT EXISTS remake_characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    char_key TEXT NOT NULL,
    name TEXT NOT NULL,
    speaker_label TEXT,
    gender TEXT DEFAULT 'unknown',
    cast_asset_id INTEGER,
    original_visual_locator TEXT DEFAULT '',
    source_thumb_path TEXT,
    base_image_path TEXT,
    voice_sample_path TEXT,
    look_sheets_json TEXT DEFAULT '[]',
    first_episode_no INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_remake_characters_project ON remake_characters (project_id, char_key)`,

  `CREATE TABLE IF NOT EXISTS remake_scenes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    scene_key TEXT NOT NULL,
    name TEXT NOT NULL,
    lighting_mood TEXT DEFAULT '',
    source_anchor_path TEXT,
    master_image_path TEXT,
    en_prompt TEXT DEFAULT '',
    is_closeup_only INTEGER DEFAULT 0,
    first_episode_no INTEGER NOT NULL DEFAULT 1,
    used_episodes_json TEXT DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_remake_scenes_project ON remake_scenes (project_id, scene_key)`,

  `CREATE TABLE IF NOT EXISTS remake_props (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    prop_key TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'prop',
    description TEXT DEFAULT '',
    source_crop_path TEXT,
    master_image_path TEXT,
    state_notes TEXT DEFAULT '',
    first_episode_no INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_remake_props_project ON remake_props (project_id, prop_key)`,

  `CREATE TABLE IF NOT EXISTS remake_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_id INTEGER NOT NULL,
    segment_index INTEGER NOT NULL,
    start_sec REAL NOT NULL,
    end_sec REAL NOT NULL,
    duration_sec REAL NOT NULL,
    primary_scene_id INTEGER,
    secondary_scene_id INTEGER,
    source_clip_path TEXT,
    source_dub_clip_path TEXT,
    contact_sheet_path TEXT,
    sub_shots_json TEXT DEFAULT '[]',
    active_characters_json TEXT DEFAULT '[]',
    active_prop_ids_json TEXT DEFAULT '[]',
    dialogue_lines_json TEXT DEFAULT '[]',
    director_plan_json TEXT,
    audio_mode TEXT NOT NULL DEFAULT 'external_dub_os',
    compiled_prompt TEXT,
    compiled_inputs_json TEXT,
    prompt_override TEXT,
    adopted_take_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_remake_segments_ep_idx ON remake_segments (episode_id, segment_index)`,

  `CREATE TABLE IF NOT EXISTS remake_takes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    episode_id INTEGER NOT NULL,
    segment_id INTEGER NOT NULL,
    sys_task_id INTEGER,
    video_model_requested TEXT NOT NULL DEFAULT 'seedance-2-0-fast-260128',
    video_model_actual TEXT,
    reference_mode_actual TEXT NOT NULL DEFAULT 'edit',
    fallback_reason TEXT DEFAULT '',
    attempt_no INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'queued',
    prompt TEXT,
    ref_images_json TEXT DEFAULT '[]',
    ref_video_path TEXT,
    ref_audios_json TEXT DEFAULT '[]',
    raw_video_path TEXT,
    norm_video_path TEXT,
    actual_duration_sec REAL,
    visual_qa_json TEXT,
    audio_qa_json TEXT,
    audio_track_choice TEXT NOT NULL DEFAULT 'native',
    error_msg TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_remake_takes_seg ON remake_takes (segment_id, id)`,
]

/**
 * 风格预设种子数据 — value 存入 dramas.style，prompt 注入生图提示词（作为前缀拼接）
 *
 * prompt 统一按多维结构书写，保证跨模型/跨镜头的风格控制力：
 *   核心媒介与渲染 → 线条/造型 → 上色/材质 → 光影 → 色彩调性 → 背景处理 → 画质锚点 → avoid 禁忌项
 */
export const stylePresetSeeds = [
  {
    name: '现代都市真人剧', value: 'live-urban', sortOrder: 1,
    prompt: '电影级现代都市真人实拍短剧剧照，使用 ARRI Alexa 35 摄影机搭配 Cooke S7/i 50mm 与 85mm 电影定焦镜头拍摄，原创非明星东亚真人影视演员选角与自然立体骨相，真实人类肌肤纹理、细腻毛孔与自然次表面散射通透感，真实发丝质感，剪裁考究的现代都市服装与真实面料织纹垂坠感，通透商业电影三点布光、干净眼神光与柔和轮廓光，浅景深自然光学焦外虚化，现代电影级精致调色，真实建筑实景空间，跨镜头演员五官身份高度一致，严禁3D CG渲染感，严禁游戏引擎塑料感，严禁动漫或2D插画风，严禁过度磨皮网红滤镜蜡像脸，严禁撞脸真实明星',
    description: '国内现代豪门/职场/甜宠实拍质感，东亚真人演员骨相、通透商业影视布光与真实肤质面料',
  },
  {
    name: '海外欧美真人短剧', value: 'live-western', sortOrder: 2,
    prompt: '好莱坞电影级竖屏真人实拍短剧剧照，ReelShort 与 DramaBox 精品欧美短剧电影质感，使用 ARRI Alexa Mini LF 摄影机搭配变形宽银幕电影定焦镜头拍摄，原创非明星欧美真人演员选角与深邃立体面部骨相，真实人类皮肤肌理、细腻毛孔与微细节，真实发质纹理，质感考究的当代欧美服饰与自然面料垂坠感，戏剧化高反差电影主光与冷暖轮廓光对冲，浓郁电影胶片调色、深邃暗部与细腻35mm胶片颗粒，柔滑光学散景，真实欧美实景环境，跨镜头演员五官身份高度一致，严禁3D CG渲染感，严禁游戏引擎画面，严禁动漫或美漫插画风，严禁塑料磨皮假脸，严禁撞脸真实明星',
    description: '海外 ReelShort / DramaBox 实拍短剧质感，欧美真人演员面孔与好莱坞高反差戏剧化电影光影',
  },
  {
    name: '3D 漫剧', value: '3d', sortOrder: 3,
    prompt: '高品质3D CG动画剧照，现代游戏引擎电影级渲染，Unreal Engine 与皮克斯级精品画质，半写实风格化三维角色与精致立体五官骨相，干净利落的雕塑感人体结构，带细腻次表面散射的真实皮肤材质着色，PBR高精度物理材质与清晰衣物纹理，体积感电影布光与柔和轮廓光，丰富景深层次与精致电影调色，高细节三维场景美术，焦点锐利，跨镜头角色建模高度一致，严禁平光寡淡照明，严禁塑料蜡像感皮肤，严禁低多边形模糊画质，严禁2D平涂赛璐璐，严禁日式二维线稿',
    description: '游戏引擎级 3D 渲染，半写实角色，当前短剧主流的 3D 漫剧质感',
  },
  {
    name: '日漫赛璐璐', value: 'anime', sortOrder: 4,
    prompt: '日本电视动画番剧质感，干净利落的赛璐璐分层硬边光影上色，清晰均匀的黑色手绘线稿，鲜明高饱和度动画色彩体系，富有表现力的日系角色五官比例与标准番剧作画，高细节手绘动画背景美术，戏剧化动画主光与网点高光细节，番剧主视觉海报级精度，跨镜头角色作画高度一致，严禁3D CG立体渲染感，严禁厚涂油画柔化过渡，严禁水彩纸张肌理，严禁真人写实照片感，严禁美漫粗黑墨线',
    description: '日式赛璐璐动画风格',
  },
  {
    name: '吉卜力手绘', value: 'ghibli', sortOrder: 5,
    prompt: '吉卜力工作室传统手绘动画电影质感，柔和温润的手绘笔触与自然有机线条，层次丰富而温暖的水彩手绘自然背景，温柔通透的自然日光与怀旧暖调光晕，低饱和大地色系自然色彩，治愈浪漫的绘本电影氛围，细腻胶片柔光颗粒，剧场版动画背景美术品质，跨镜头角色设定高度一致，严禁生硬赛璐璐色块切割，严禁3D渲染感，严禁刺眼霓虹过饱和色彩，严禁锐利数码硬边，严禁真人照片写实',
    description: '吉卜力手绘治愈风',
  },
  {
    name: '水彩绘本', value: 'watercolor', sortOrder: 6,
    prompt: '细腻水彩绘本插画风格，柔和半透明水彩层叠晕染，清晰可见的冷压水彩纸纹理，灵动流畅的手绘水彩笔触与自然水渍边缘扩散，轻盈通透的空气感氛围，和谐柔和的粉彩配色，富有童话绘本韵味的艺术表现，收放自如的写意边缘，跨镜头角色造型高度一致，严禁粗重黑线勾边，严禁数码喷枪塑料平滑感，严禁刺眼高反差强光，严禁3D渲染感，严禁真人照片写实',
    description: '水彩插画质感',
  },
  {
    name: '美式漫画', value: 'comic', sortOrder: 7,
    prompt: '欧美图像小说美式漫画风格，粗犷有力的高对比黑色墨线勾勒，经典半色调网点阴影与网屏渐变肌理，浓郁高饱和动态撞色与强烈明暗反差，戏剧化聚光灯舞台感照明，硬朗平面印刷漫画质感，锐利手绘排线与墨水细节，极具张力的电影感漫画分镜构图，跨镜头角色画风高度一致，严禁厚涂柔和过渡，严禁水彩晕染，严禁真人照片写实，严禁3D CG渲染感，严禁日漫赛璐璐画风',
    description: '美式漫画粗线条风格',
  },
  {
    name: '国风 2.5D', value: 'guofeng', sortOrder: 8,
    prompt: '中国国风2.5D半写实插画动画质感，精品国漫仙侠级角色美术，飘逸灵动的东方线条韵味，考究的中国传统东方美学纹样与器物细节，富有水墨意境层次的大气国风背景，细腻丝绸纱罗与刺绣材质肌理，柔美通透的体积微光与薄雾气韵，典雅低饱和宝石色系东方配色，仙侠古装剧主视觉海报品质，跨镜头角色容貌高度一致，严禁2D平涂赛璐璐，严禁美漫粗黑墨线，严禁现代真人照片感，严禁塑料3D建模感，未指定时严禁出现现代服饰与现代道具',
    description: '国风动画/仙侠剧质感，2.5D 半写实',
  },
  {
    name: '韩系网漫', value: 'webtoon', sortOrder: 9,
    prompt: '韩国精品条漫网漫风格，干净细腻的数码厚涂平顺渐变上色，修长优雅的韩漫人物头身比例，精致深邃且高光灵动的眼神刻画，清透柔光肤质表现，浪漫唯美的戏剧化光影氛围，现代时尚柔和至鲜明的色彩搭配，考究精致的韩系服饰面料与发丝刻画，顶级条漫封面级画质，跨镜头角色颜值画风高度一致，严禁粗重黑色墨线勾边，严禁美漫网点肌理，严禁3D建模渲染感，严禁水彩纸纹理，严禁Q版二头身比例',
    description: '韩国条漫/网漫精致上色风',
  },
  {
    name: '黑白漫画', value: 'noir', sortOrder: 10,
    prompt: '高对比度黑白漫画与暗黑电影墨水风格，纯粹黑白单色墨线艺术，富有张力的排线与交叉排线阴影刻画，大面积纯粹浓黑块面与戏剧化留白构图，细腻漫画灰阶网点层次，凌厉果断的手绘钢笔墨线，黑色电影硬朗光影切割，专业漫画原稿级画质，跨镜头角色造型高度一致，严禁出现任何彩色色相，严禁灰蒙模糊涂抹感，严禁油画柔和边缘，严禁真人照片写实，严禁3D渲染感',
    description: '黑白漫/ Noir 高对比墨水风',
  },
]

/**
 * 旧版种子 prompt（v1 一句话 & v2 英文长段）— 用于内容寻址升级：
 * 仅当库中行的 prompt 仍等于旧种子值（未被用户在设置页编辑过）才覆盖为新中文 prompt
 */
const LEGACY_SEED_PROMPTS: Record<string, string[]> = {
  'live-urban': [
    'photorealistic live-action modern urban drama film still, shot on ARRI Alexa 35 with Cooke S7/i 50mm & 85mm cinema prime lens, fictional East Asian television drama actor casting, original non-celebrity facial features, natural human skin texture with subtle pores and realistic subsurface scattering, authentic hair strands, tailored modern urban wardrobe with realistic fabric weave and drape, crisp commercial cinema three-point lighting with clean catchlights and soft rim light, shallow depth of field with natural optical bokeh, refined modern film color grading, real-world architectural environments, consistent actor identity across shots, avoid 3D CGI render, avoid game-engine look, avoid anime or 2D illustration, avoid plastic waxy airbrushed beauty-filter skin, avoid real celebrity lookalike',
  ],
  'live-western': [
    'photorealistic Hollywood live-action vertical drama film still, ReelShort and DramaBox premium cinema look, shot on ARRI Alexa Mini LF with anamorphic cinema prime lens, fictional Western live-action drama actor casting, original non-celebrity sculpted facial features, natural human skin texture with fine pores and lifelike micro-details, authentic hair texture, luxury contemporary wardrobe with realistic fabric drape, dramatic high-contrast cinematic key and warm-cool rim lighting, rich filmic color grading with deep shadows and subtle 35mm film grain, creamy optical bokeh, real-world upscale environments, consistent actor identity across shots, avoid 3D CGI render, avoid game-engine look, avoid anime or comic illustration, avoid plastic over-smoothed skin, avoid real celebrity lookalike',
  ],
  '3d': [
    '3D CG animation style, game-engine quality render, semi-realistic stylized characters, refined facial features, detailed materials and textures, cinematic lighting, high detail',
    'high-quality 3D CG animation still, modern game-engine cinematic render, Unreal Engine and Pixar grade quality, semi-realistic stylized characters with refined facial features, clean sculpted anatomy, detailed skin shader with subtle subsurface scattering, PBR materials with crisp detailed textures, volumetric cinematic lighting with soft rim light, rich depth of field, polished film color grading, detailed environment art, sharp focus, consistent character design across shots, avoid flat lighting, avoid plastic waxy skin, avoid low-poly blurry look, avoid 2D flat cel shading, avoid anime line art',
  ],
  anime: [
    'Japanese anime style, cel shading, clean crisp line art, vivid saturated colors, expressive character designs, detailed painted backgrounds',
    'Japanese TV anime style, clean cel shading with hard-edged shadow shapes, crisp uniform black line art, vivid saturated color palette, expressive large-eyed character design with on-model proportions, detailed hand-painted anime backgrounds, dramatic anime key lighting with screentone highlights, key-visual poster quality, consistent character design across shots, avoid 3D CGI look, avoid painterly soft blending, avoid watercolor texture, avoid photorealism, avoid thick western comic outlines',
  ],
  ghibli: [
    'Studio Ghibli style, hand-drawn animation, soft watercolor painted backgrounds, warm nostalgic lighting, gentle natural palette, whimsical cozy atmosphere',
    'Studio Ghibli hand-drawn animation style, soft painterly brushwork with organic hand-crafted line quality, lush warm watercolor painted backgrounds, gentle natural daylight with nostalgic warm glow, muted earthy natural color palette, whimsical cozy storybook atmosphere, subtle film-grain softness, theatrical background art quality, consistent character design across shots, avoid hard cel shading, avoid 3D render look, avoid neon over-saturated colors, avoid sharp digital edges, avoid photorealism',
  ],
  watercolor: [
    'watercolor illustration style, soft translucent washes, visible paper texture, delicate fluid brushwork, light airy atmosphere, hand-painted storybook feel',
    'delicate watercolor storybook illustration, soft translucent color washes, visible cold-press paper texture, fluid hand-painted brushstrokes with gentle pigment bleeds, light airy atmosphere, harmonious pastel palette, whimsical children book charm, loose expressive edges, consistent character design across shots, avoid bold black outlines, avoid digital airbrush look, avoid harsh contrast, avoid 3D rendering, avoid photorealism',
  ],
  comic: [
    'Western comic book style, bold black ink outlines, halftone dot shading, dynamic saturated colors, dramatic contrast lighting, flat graphic novel look',
    'Western graphic-novel comic book style, bold confident black ink outlines, halftone dot shading and screentone gradients, dynamic saturated colors with dramatic contrast, dramatic spotlight lighting, flat graphic print look, sharp inking details, dynamic cinematic composition, consistent character design across shots, avoid painterly soft blending, avoid watercolor washes, avoid photorealistic rendering, avoid 3D CGI look, avoid anime cel shading',
  ],
  guofeng: [
    'Chinese guofeng 2.5D illustration style, semi-realistic donghua-quality character art, elegant flowing line work, rich traditional Chinese aesthetic elements, layered ink-wash inspired atmospheric backgrounds, refined silk and fabric textures, soft luminous lighting with gentle haze, sophisticated muted jewel-tone palette, xianxia drama poster quality, consistent character design across shots, avoid flat cel shading, avoid western comic ink style, avoid photorealism, avoid plastic 3D look, avoid modern clothing and props unless specified',
  ],
  webtoon: [
    'Korean webtoon manhwa style, clean digital painting with soft gradient shading, slim elegant character proportions, large expressive eyes with detailed highlights, soft glowing skin rendering, romantic dreamy lighting, modern pastel-to-vivid color palette, detailed fashion and fabric rendering, webtoon key visual quality, consistent character design across shots, avoid heavy black ink outlines, avoid halftone dots, avoid 3D render look, avoid watercolor paper texture, avoid chibi proportions',
  ],
  noir: [
    'black and white manga illustration, high-contrast monochrome ink work, dynamic hatching and cross-hatching shading, bold solid blacks with dramatic negative space, screentone gray gradation, expressive confident ink linework, cinematic noir lighting, professional manga page quality, consistent character design across shots, strictly no color, avoid grayscale blur smudging, avoid painterly soft edges, avoid photorealism, avoid 3D render look',
  ],
}

/**
 * 已下架的种子预设 — 内容寻址删除：仅当库中行的 prompt 仍是种子原文
 * （未被用户编辑过）才删除；用户改过的同名行视为用户数据保留。
 * live（真人写实）：真人影像过不了平台真人内容审核，下架。
 */
const REMOVED_SEED_PROMPTS: Record<string, string> = {
  live: 'ultra-realistic cinematic live-action look, professional film photography, natural skin tones with detailed pores and realistic texture, true human anatomy and proportions, shallow depth of field with creamy bokeh, cinematic three-point lighting, subtle film grain, 35mm lens cinematic framing, true-to-life color grading, detailed real-world environments, consistent actor appearance across shots, avoid cartoon or anime features, avoid 3D render look, avoid illustration style, avoid plastic waxy skin, avoid over-smoothing beauty filter',
}

// INSERT ... SELECT WHERE NOT EXISTS → 幂等：只补缺失行，不覆盖用户编辑
// （SQLite 无 FROM DUAL，无 FROM 的 SELECT 合法）
const SEED_SQL = 'INSERT INTO style_presets ("name", "value", "prompt", "description", "sort_order", "is_active", "created_at", "updated_at") SELECT ?, ?, ?, ?, ?, 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM style_presets WHERE value = ?)'
// 内容寻址升级：命中旧种子原文才更新（用户在设置页改过的行不动）
const UPGRADE_SQL = 'UPDATE style_presets SET "name" = ?, "prompt" = ?, "description" = ?, "sort_order" = ?, "updated_at" = ? WHERE "value" = ? AND "prompt" = ?'
// 未被用户修改过 prompt 的种子行同步排序位次（确保新增置顶预设后排序无冲突）
const SYNC_ORDER_SQL = 'UPDATE style_presets SET "sort_order" = ?, "updated_at" = ? WHERE "value" = ? AND "prompt" = ? AND "sort_order" != ?'
// 内容寻址下架：命中下架种子原文才删除
const REMOVE_SQL = 'DELETE FROM style_presets WHERE "value" = ? AND "prompt" = ?'

export function initSqliteSchema(sqlite: Database.Database) {
  const runInit = sqlite.transaction(() => {
    for (const statement of sqliteSchemaStatements) {
      sqlite.exec(statement)
    }
  // 兼容已安装的桌面版；仅增加任务恢复元数据与造型卡关联字段，不改写历史生成结果。
  const taskColumns = new Set((sqlite.prepare('PRAGMA table_info(sys_task)').all() as { name: string }[]).map(c => c.name))
  for (const [name, type] of Object.entries({ config_id: 'INTEGER', config_base_url: 'TEXT', stage: 'TEXT', error_code: 'TEXT', styling_id: 'INTEGER', cost_info: 'TEXT' })) {
    if (!taskColumns.has(name)) sqlite.exec(`ALTER TABLE sys_task ADD COLUMN ${name} ${type}`)
  }
  // 角色音色由用户上传或从音色库选绑；旧库补充可空字段，不修改已有角色和图片。
  const characterColumns = new Set((sqlite.prepare('PRAGMA table_info(characters)').all() as { name: string }[]).map(c => c.name))
  for (const name of ['voice_audio_url', 'voice_audio_name']) {
    if (!characterColumns.has(name)) sqlite.exec(`ALTER TABLE characters ADD COLUMN ${name} TEXT`)
  }
  if (!characterColumns.has('voice_library_id')) {
    sqlite.exec('ALTER TABLE characters ADD COLUMN voice_library_id INTEGER')
  }
  // 分镜级角色造型卡选择：旧库补充可空 styling_id（NULL 代表使用角色默认主造型）
  const sbCharColumns = new Set((sqlite.prepare('PRAGMA table_info(storyboard_characters)').all() as { name: string }[]).map(c => c.name))
  if (!sbCharColumns.has('styling_id')) {
    sqlite.exec('ALTER TABLE storyboard_characters ADD COLUMN styling_id INTEGER')
  }
  // 剧目级内容语言（NULL 时回退全局 content_language，支持海外英文/西语/日韩与中文剧目并存）
  const dramaColumns = new Set((sqlite.prepare('PRAGMA table_info(dramas)').all() as { name: string }[]).map(c => c.name))
  if (!dramaColumns.has('language')) {
    sqlite.exec('ALTER TABLE dramas ADD COLUMN language TEXT')
  }
  // 成片合并记录补充 timeline_json 快照列
  const mergeColumns = new Set((sqlite.prepare('PRAGMA table_info(video_merges)').all() as { name: string }[]).map(c => c.name))
  if (!mergeColumns.has('timeline_json')) {
    sqlite.exec('ALTER TABLE video_merges ADD COLUMN timeline_json TEXT')
  }
  // 分镜站位骨架故事板（图2《场景与走位设计》）及结构化站位/机位数据列
  const sbColumns = new Set((sqlite.prepare('PRAGMA table_info(storyboards)').all() as { name: string }[]).map(c => c.name))
  for (const col of ['blocking_prompt', 'blocking_image', 'staging_json', 'clay_video_url', 'clay_scene_json']) {
    if (!sbColumns.has(col)) sqlite.exec(`ALTER TABLE storyboards ADD COLUMN ${col} TEXT`)
  }
  // 全局导演助手消息表补充深度思考正文列（支持前端默认收起、展开查看完整推理）
  const assistantMsgColumns = new Set((sqlite.prepare('PRAGMA table_info(assistant_messages)').all() as { name: string }[]).map(c => c.name))
  if (!assistantMsgColumns.has('reasoning_text')) {
    sqlite.exec('ALTER TABLE assistant_messages ADD COLUMN reasoning_text TEXT')
  }
  // 替换工作室分段补充内部子镜头列表与集数关联列（支持多集管理与跨集共享角色库）
  const replaceSegColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_segments)').all() as { name: string }[]).map(c => c.name))
  if (!replaceSegColumns.has('sub_shots_json')) {
    sqlite.exec('ALTER TABLE replace_segments ADD COLUMN sub_shots_json TEXT')
  }
  if (!replaceSegColumns.has('episode_id')) {
    sqlite.exec('ALTER TABLE replace_segments ADD COLUMN episode_id INTEGER')
  }
  if (!replaceSegColumns.has('item_bindings_json')) {
    sqlite.exec('ALTER TABLE replace_segments ADD COLUMN item_bindings_json TEXT')
  }
  for (const col of [
    ['director_plan_json', 'TEXT'],
    ['opening_anchor_path', 'TEXT'],
    ['opening_anchor_task_id', 'INTEGER'],
    ['compiled_prompt_override', 'TEXT'],
    ['scene_groups_json', 'TEXT'],
  ] as const) {
    if (!replaceSegColumns.has(col[0])) {
      sqlite.exec(`ALTER TABLE replace_segments ADD COLUMN ${col[0]} ${col[1]}`)
    }
  }
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_replace_segments_episode_idx ON replace_segments (episode_id, idx)')

  const replaceCharColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_characters)').all() as { name: string }[]).map(c => c.name))
  if (!replaceCharColumns.has('replace_mode')) {
    sqlite.exec("ALTER TABLE replace_characters ADD COLUMN replace_mode TEXT DEFAULT 'replace_actor'")
    sqlite.exec("UPDATE replace_characters SET replace_mode = CASE WHEN replace_enabled = 0 THEN 'keep' ELSE 'replace_actor' END WHERE replace_mode IS NULL")
  }
  for (const col of [
    ['cast_asset_id', 'INTEGER'],
    ['gender', "TEXT DEFAULT 'unknown'"],
    ['speaker_label', 'TEXT'],
    ['voice_audio_path', 'TEXT'],
    ['look_sheets_json', 'TEXT'],
  ] as const) {
    if (!replaceCharColumns.has(col[0])) {
      sqlite.exec(`ALTER TABLE replace_characters ADD COLUMN ${col[0]} ${col[1]}`)
    }
  }

  const replaceSceneColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_scenes)').all() as { name: string }[]).map(c => c.name))
  if (!replaceSceneColumns.has('source_wide_frame_path')) {
    sqlite.exec('ALTER TABLE replace_scenes ADD COLUMN source_wide_frame_path TEXT')
  }

  const replaceTakeColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_takes)').all() as { name: string }[]).map(c => c.name))
  if (!replaceTakeColumns.has('episode_id')) {
    sqlite.exec('ALTER TABLE replace_takes ADD COLUMN episode_id INTEGER')
  }

  const replaceProjColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_projects)').all() as { name: string }[]).map(c => c.name))
  if (!replaceProjColumns.has('project_type')) {
    sqlite.exec("ALTER TABLE replace_projects ADD COLUMN project_type TEXT NOT NULL DEFAULT 'visual_replace'")
  }

  const replaceEpColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_episodes)').all() as { name: string }[]).map(c => c.name))
  if (!replaceEpColumns.has('subtitle_erase_json')) {
    sqlite.exec('ALTER TABLE replace_episodes ADD COLUMN subtitle_erase_json TEXT')
  }
  if (!replaceEpColumns.has('glossary_json')) {
    sqlite.exec('ALTER TABLE replace_episodes ADD COLUMN glossary_json TEXT')
  }
  if (!replaceEpColumns.has('audio_context_json')) {
    sqlite.exec('ALTER TABLE replace_episodes ADD COLUMN audio_context_json TEXT')
  }
  for (const col of [
    ['dubbed_audio_path', 'TEXT'],
    ['dry_vocal_path', 'TEXT'],
    ['bgm_audio_path', 'TEXT'],
    ['dub_cues_json', 'TEXT'],
    ['episode_genre_and_tone', 'TEXT'],
  ] as const) {
    if (!replaceEpColumns.has(col[0])) {
      sqlite.exec(`ALTER TABLE replace_episodes ADD COLUMN ${col[0]} ${col[1]}`)
    }
  }

  const replaceDubColumns = new Set((sqlite.prepare('PRAGMA table_info(replace_dubs)').all() as { name: string }[]).map(c => c.name))
  if (!replaceDubColumns.has('seed_video_path')) {
    sqlite.exec('ALTER TABLE replace_dubs ADD COLUMN seed_video_path TEXT')
  }

  // 存量单集替换项目自动无损迁移为「第 1 集」，保留已有原片、分段与角色/场景定妆数据
  const legacyReplaceProjects = sqlite.prepare(`
    SELECT id, source_path, source_audio_path, poster_path, duration_sec, fps, width, height,
           aspect_ratio, has_audio, export_path, export_zip_path, created_at, updated_at
    FROM replace_projects p
    WHERE NOT EXISTS (SELECT 1 FROM replace_episodes e WHERE e.project_id = p.id)
  `).all() as Array<Record<string, any>>
  if (legacyReplaceProjects.length > 0) {
    const insertEpStmt = sqlite.prepare(`
      INSERT INTO replace_episodes (
        project_id, episode_no, title, source_path, source_audio_path, poster_path,
        duration_sec, fps, width, height, aspect_ratio, has_audio,
        export_path, export_zip_path, created_at, updated_at
      ) VALUES (?, 1, '第 1 集', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const backfillSegStmt = sqlite.prepare('UPDATE replace_segments SET episode_id = ? WHERE project_id = ? AND episode_id IS NULL')
    const backfillTakeStmt = sqlite.prepare('UPDATE replace_takes SET episode_id = ? WHERE project_id = ? AND episode_id IS NULL')
    for (const lp of legacyReplaceProjects) {
      const info = insertEpStmt.run(
        lp.id,
        lp.source_path ?? null,
        lp.source_audio_path ?? null,
        lp.poster_path ?? null,
        lp.duration_sec ?? null,
        lp.fps ?? null,
        lp.width ?? null,
        lp.height ?? null,
        lp.aspect_ratio ?? null,
        lp.has_audio ? 1 : 0,
        lp.export_path ?? null,
        lp.export_zip_path ?? null,
        lp.created_at,
        lp.updated_at,
      )
      const epId = Number(info.lastInsertRowid)
      backfillSegStmt.run(epId, lp.id)
      backfillTakeStmt.run(epId, lp.id)
    }
    console.log(`🎬 已将 ${legacyReplaceProjects.length} 个存量替换项目无损升级为多集结构（第 1 集）`)
  }
  const insertSeed = sqlite.prepare(SEED_SQL)
  const upgradeSeed = sqlite.prepare(UPGRADE_SQL)
  const syncOrderSeed = sqlite.prepare(SYNC_ORDER_SQL)
  const removeSeed = sqlite.prepare(REMOVE_SQL)
  for (const s of stylePresetSeeds) {
    const ts = new Date().toISOString()
    insertSeed.run(s.name, s.value, s.prompt, s.description, s.sortOrder, ts, ts, s.value)
    syncOrderSeed.run(s.sortOrder, ts, s.value, s.prompt, s.sortOrder)
    const legacyPrompts = LEGACY_SEED_PROMPTS[s.value] || []
    for (const legacyPrompt of legacyPrompts) {
      const res = upgradeSeed.run(s.name, s.prompt, s.description, s.sortOrder, ts, s.value, legacyPrompt)
      if (res.changes > 0) console.log(`🎨 风格预设「${s.name}」已升级为中文结构化提示词`)
    }
  }
  for (const [value, prompt] of Object.entries(REMOVED_SEED_PROMPTS)) {
    const res = removeSeed.run(value, prompt)
    if (res.changes > 0) console.log(`🗑️ 风格预设「${value}」已下架`)
  }

  // 一次性幂等升级：为已接入的拓途办公（tokensatu.cn）首选视频配置补充 happywan / happywan-prime 并设为默认首选模型
  const happywanMigKey = 'migration_tokensatu_happywan_default_v1'
  const happywanMigrated = sqlite.prepare('SELECT value FROM app_settings WHERE key = ?').get(happywanMigKey) as { value?: string } | undefined
  if (!happywanMigrated) {
    const videoRows = sqlite.prepare(
      "SELECT id, name, base_url, model, priority FROM ai_service_configs WHERE service_type = 'video'",
    ).all() as Array<{ id: number; name: string | null; base_url: string | null; model: string | null; priority: number | null }>
    const tokensatuRe = /^https?:\/\/(?:www\.)?tokensatu\.cn(?:[:/]|$)/i
    const tokensatuVideoRows = videoRows.filter(r => tokensatuRe.test(String(r.base_url || '').trim()))
    const maxOtherPriority = videoRows
      .filter(r => !tokensatuRe.test(String(r.base_url || '').trim()))
      .reduce((max, r) => Math.max(max, Number(r.priority || 0)), 0)
    const ts = new Date().toISOString()
    const updateStmt = sqlite.prepare('UPDATE ai_service_configs SET name = ?, model = ?, priority = ?, updated_at = ? WHERE id = ?')
    for (const row of tokensatuVideoRows) {
      let existingModels: string[] = []
      const raw = String(row.model || '').trim()
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) existingModels = parsed.map(x => String(x || '').trim()).filter(Boolean)
          else if (typeof parsed === 'string' && parsed.trim()) existingModels = [parsed.trim()]
        } catch {
          existingModels = [raw]
        }
      }
      const nextModels = [...new Set(['happywan', 'happywan-prime', ...existingModels])]
      const nextPriority = Math.max(Number(row.priority || 0), 201, maxOtherPriority + 1)
      const nextName = row.name === '拓途办公 · Seedance 视频生成'
        ? '拓途办公 · HappyWan & Seedance 视频生成'
        : (row.name || '拓途办公 · HappyWan & Seedance 视频生成')
      updateStmt.run(nextName, JSON.stringify(nextModels), nextPriority, ts, row.id)
      console.log(`🎬 拓途办公首选视频配置 #${row.id} 已默认启用 happywan`)
    }
    sqlite.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(happywanMigKey, '1', ts)
  }

  // 一次性幂等升级：为已接入的拓途办公（tokensatu.cn）音频配置补充模型广场新上架的 dramadub 视频配音译制模型
  const dramadubMigKey = 'migration_tokensatu_dramadub_v1'
  const dramadubMigrated = sqlite.prepare('SELECT value FROM app_settings WHERE key = ?').get(dramadubMigKey) as { value?: string } | undefined
  if (!dramadubMigrated) {
    const audioRows = sqlite.prepare(
      "SELECT id, name, base_url, model FROM ai_service_configs WHERE service_type = 'audio'",
    ).all() as Array<{ id: number; name: string | null; base_url: string | null; model: string | null }>
    const tokensatuRe = /^https?:\/\/(?:www\.)?tokensatu\.cn(?:[:/]|$)/i
    const ts = new Date().toISOString()
    const updateAudioStmt = sqlite.prepare('UPDATE ai_service_configs SET name = ?, model = ?, updated_at = ? WHERE id = ?')
    for (const row of audioRows) {
      if (!tokensatuRe.test(String(row.base_url || '').trim())) continue
      let existingModels: string[] = []
      const raw = String(row.model || '').trim()
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) existingModels = parsed.map(x => String(x || '').trim()).filter(Boolean)
          else if (typeof parsed === 'string' && parsed.trim()) existingModels = [parsed.trim()]
        } catch {
          existingModels = [raw]
        }
      }
      if (!existingModels.length) existingModels = ['doubao-seed-audio-1-5-261128']
      if (!existingModels.some(m => m.toLowerCase() === 'dramadub')) {
        existingModels.push('dramadub')
      }
      const nextName = row.name === '拓途办公 · SeedAudio 音频生成'
        ? '拓途办公 · SeedAudio & DramaDub 音频译制'
        : (row.name || '拓途办公 · SeedAudio & DramaDub 音频译制')
      updateAudioStmt.run(nextName, JSON.stringify(existingModels), ts, row.id)
      console.log(`🎙️ 拓途办公音频配置 #${row.id} 已补充 dramadub 视频配音译制模型`)
    }
    sqlite.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(dramadubMigKey, '1', ts)
  }

  // 一次性幂等升级：为已接入的拓途办公（tokensatu.cn）视频配置补充自建 minimaxh3 模型
  const minimaxh3MigKey = 'migration_tokensatu_minimaxh3_v1'
  const minimaxh3Migrated = sqlite.prepare('SELECT value FROM app_settings WHERE key = ?').get(minimaxh3MigKey) as { value?: string } | undefined
  if (!minimaxh3Migrated) {
    const videoRows = sqlite.prepare(
      "SELECT id, base_url, model FROM ai_service_configs WHERE service_type = 'video'",
    ).all() as Array<{ id: number; base_url: string | null; model: string | null }>
    const tokensatuRe = /^https?:\/\/(?:www\.)?tokensatu\.cn(?:[:/]|$)/i
    const ts = new Date().toISOString()
    const updateVideoStmt = sqlite.prepare('UPDATE ai_service_configs SET model = ?, updated_at = ? WHERE id = ?')
    for (const row of videoRows) {
      if (!tokensatuRe.test(String(row.base_url || '').trim())) continue
      let existingModels: string[] = []
      const raw = String(row.model || '').trim()
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) existingModels = parsed.map(x => String(x || '').trim()).filter(Boolean)
          else if (typeof parsed === 'string' && parsed.trim()) existingModels = [parsed.trim()]
        } catch {
          existingModels = [raw]
        }
      }
      if (!existingModels.some(m => m.toLowerCase() === 'minimaxh3')) {
        const insertAt = Math.min(2, existingModels.length)
        existingModels.splice(insertAt, 0, 'minimaxh3')
        updateVideoStmt.run(JSON.stringify(existingModels), ts, row.id)
        console.log(`🎬 拓途办公视频配置 #${row.id} 已补充自建 minimaxh3 模型`)
      }
    }
    sqlite.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(minimaxh3MigKey, '1', ts)
  }

  // 复刻工作室跨集导演记忆 + 全模态导演模型 + 提示词槽位映射列平滑迁移（幂等）
  const remakeProjCols = new Set((sqlite.prepare('PRAGMA table_info(remake_projects)').all() as { name: string }[]).map(c => c.name))
  if (!remakeProjCols.has('director_model')) {
    sqlite.exec("ALTER TABLE remake_projects ADD COLUMN director_model TEXT NOT NULL DEFAULT 'seed-2-2-turbo-261215'")
  }
  if (!remakeProjCols.has('director_memory_json')) {
    sqlite.exec('ALTER TABLE remake_projects ADD COLUMN director_memory_json TEXT')
  }
  const remakeEpCols = new Set((sqlite.prepare('PRAGMA table_info(remake_episodes)').all() as { name: string }[]).map(c => c.name))
  if (!remakeEpCols.has('continuity_link_json')) {
    sqlite.exec('ALTER TABLE remake_episodes ADD COLUMN continuity_link_json TEXT')
  }
  if (!remakeEpCols.has('director_model_used')) {
    sqlite.exec('ALTER TABLE remake_episodes ADD COLUMN director_model_used TEXT')
  }
  const remakeSegCols = new Set((sqlite.prepare('PRAGMA table_info(remake_segments)').all() as { name: string }[]).map(c => c.name))
  if (!remakeSegCols.has('compiled_inputs_json')) {
    sqlite.exec('ALTER TABLE remake_segments ADD COLUMN compiled_inputs_json TEXT')
  }
  const arkAssetCols = new Set((sqlite.prepare('PRAGMA table_info(volcengine_ark_assets)').all() as { name: string }[]).map(c => c.name))
  if (!arkAssetCols.has('image_sha256')) {
    sqlite.exec("ALTER TABLE volcengine_ark_assets ADD COLUMN image_sha256 TEXT DEFAULT ''")
  }
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_volcengine_ark_assets_sha256 ON volcengine_ark_assets (image_sha256)')
  })
  runInit()
}
