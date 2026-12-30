<template>
  <div class="remake-studio">
    <!-- 顶部专业工具栏 -->
    <header class="studio-header">
      <div class="header-left">
        <button class="btn-icon" title="返回复刻工作室大厅" @click="navigateTo('/remake')">
          <ArrowLeft :size="16" />
        </button>
        <div class="proj-head">
          <h1 class="proj-title">{{ detail?.project.title || '加载中…' }}</h1>
          <span v-if="detail?.active_episode" class="ep-pill">
            第 {{ detail.active_episode.episode_no }} 集 · {{ detail.active_episode.title }}
          </span>
          <span
            v-if="detail?.active_episode?.continuity_link"
            class="cont-pill"
            :class="detail.active_episode.continuity_link.mode"
            :title="detail.active_episode.continuity_link.reason"
          >
            {{ continuityModeLabel(detail.active_episode.continuity_link.mode) }}
          </span>
        </div>
      </div>

      <div v-if="detail" class="header-controls">
        <div class="ctrl-group" title="全模态拉片导演模型（负责跨集记忆、衔接判定与分镜拆解）">
          <span class="ctrl-lbl">拉片导演</span>
          <select v-model="projDirectorModel" class="h-select" @change="saveProjectSettings">
            <option v-for="dm in detail.director_models" :key="dm.id" :value="dm.id">{{ dm.shortLabel }}</option>
          </select>
        </div>
        <div class="ctrl-group" title="视频编辑模型（所选即所得，不自动降级）">
          <span class="ctrl-lbl">视频模型</span>
          <select v-model="projModel" class="h-select" @change="saveProjectSettings">
            <option v-for="m in detail.models" :key="m.id" :value="m.id">{{ m.label }}</option>
          </select>
        </div>
        <select v-model="projRefMode" class="h-select compact" title="生成模式（切换后自动重编译全剧提示词与参考槽位）" @change="saveProjectSettings">
          <option value="edit">视频编辑 (edit)</option>
          <option value="reference">纯分镜复刻 (reference)</option>
        </select>
        <select
          v-if="projRefMode === 'edit'"
          v-model="projEditAudioMode"
          class="h-select compact"
          title="视频编辑输入参考视频的音轨策略（推荐「译制英文有声」：先用 DramaDub 替换原片为英语人声+原BGM/音效，再带英文有声参考换人物对嘴，0中文串音且全集锁音色）"
          @change="saveProjectSettings"
        >
          <option value="dubbed">译制英文有声（推荐·锁音色+保BGM）</option>
          <option value="silent">静音输入 (-an)</option>
          <option value="source">原片中文音轨（易串中文）</option>
        </select>
        <select v-model="projResolution" class="h-select compact" title="视频生成分辨率（测试默认 480p）" @change="saveProjectSettings">
          <option value="480p">480p（测试）</option>
          <option value="720p">720p（高清）</option>
          <option value="1080p">1080p</option>
        </select>
        <select v-model="projAudioStrategy" class="h-select compact" title="口型与音轨策略（默认原生对嘴+原片BGM，暂不用外部音轨）" @change="saveProjectSettings">
          <option value="native_all">原生对嘴 + 原片BGM（默认）</option>
          <option value="hybrid_native_spoken">智能混合（开口原生+OS外配）</option>
          <option value="external_dub_all">全程外部译制音轨</option>
        </select>
        <div class="ctrl-group" title="视频生成并发提交与队列上限（严格控制在 5 以下，最高 4 并发）">
          <span class="ctrl-lbl">并发</span>
          <select v-model.number="projConcurrency" class="h-select compact" @change="saveProjectSettings">
            <option :value="1">1 路</option>
            <option :value="2">2 路</option>
            <option :value="3">3 路</option>
            <option :value="4">4 路</option>
          </select>
        </div>
        <button class="btn btn-ghost btn-sm" @click="loadDetail(activeEpisodeId)">
          <RefreshCw :size="13" />
          刷新
        </button>
      </div>
    </header>

    <!-- 后台任务实时进度条 -->
    <div v-if="activeJob && activeJob.status === 'running'" class="job-banner">
      <div class="job-info">
        <Loader2 :size="14" class="spin" />
        <span>{{ activeJob.message }}</span>
        <strong>{{ activeJob.progress }}%</strong>
      </div>
      <div class="job-bar"><div class="job-fill" :style="{ width: `${activeJob.progress}%` }" /></div>
      <button class="btn btn-ghost btn-xs" @click="handleCancelJob">取消</button>
    </div>

    <div class="studio-body">
      <!-- 左侧多集剧集栏 -->
      <aside class="ep-rail">
        <div class="rail-head">
          <span>剧集列表 ({{ detail?.episodes.length || 0 }})</span>
          <label class="btn btn-primary btn-xs upload-lbl">
            <Plus :size="13" />
            <span>上传剧集</span>
            <input type="file" accept="video/*,.mp4,.mov,.mkv,.webm" hidden @change="handleUploadEpisode" />
          </label>
        </div>

        <div class="ep-list">
          <div
            v-for="epItem in detail?.episodes || []"
            :key="epItem.id"
            class="ep-card"
            :class="{ active: epItem.id === activeEpisodeId }"
            @click="selectEpisode(epItem.id)"
          >
            <div class="ep-thumb">
              <img v-if="epItem.poster_path" :src="remakeMediaUrl(epItem.poster_path)" :alt="epItem.title" />
              <Film v-else :size="18" class="muted-icon" />
              <span class="ep-no">EP {{ epItem.episode_no }}</span>
            </div>
            <div class="ep-meta">
              <div class="ep-name">{{ epItem.title }}</div>
              <div class="ep-sub">
                <span v-if="epItem.duration_sec">{{ epItem.duration_sec.toFixed(1) }}s</span>
                <span class="ep-status" :class="epItem.status">{{ epStatusLabel(epItem.status) }}</span>
              </div>
              <div v-if="epItem.continuity_link" class="ep-cont-mini" :class="epItem.continuity_link.mode">
                {{ continuityModeShort(epItem.continuity_link.mode) }}
              </div>
            </div>
            <button class="icon-del" title="删除该集" @click.stop="handleDeleteEpisode(epItem)">
              <Trash2 :size="12" />
            </button>
          </div>
        </div>

        <!-- 跨集资产圣经 & 导演记忆概览 -->
        <div v-if="detail" class="rail-bible">
          <div class="rail-bible-title">
            <Brain :size="13" />
            <span>导演跨集记忆与圣经</span>
          </div>
          <div class="rail-stats">
            <div><span>角色</span><strong>{{ detail.characters.length }}</strong></div>
            <div><span>定妆</span><strong>{{ lockedLooksCount }}/{{ totalLooksCount }}</strong></div>
            <div><span>场景</span><strong>{{ detail.scenes.length }}</strong></div>
            <div><span>道具</span><strong>{{ detail.props.length }}</strong></div>
          </div>
          <div class="rail-mem-row">
            <span>已记集数</span>
            <strong>{{ detail.project.director_memory?.episodeLogs?.length || 0 }} / {{ detail.episodes.length }} 集</strong>
          </div>
          <p class="rail-tip">拉片导演自动记忆全剧人物、造型、场景、道具与逐集衔接关系，跨集复用不断层。</p>
        </div>
      </aside>

      <!-- 右侧四步主工作区 -->
      <main class="studio-main">
        <div v-if="!detail?.active_episode" class="empty-stage">
          <UploadCloud :size="40" class="accent-icon" />
          <h3>请先在左侧上传第 1 集原片</h3>
          <p>上传视频后，选择全模态拉片导演模型建立全剧跨集记忆、角色定妆照、场景母版与分镜视频编辑提示词。</p>
          <label class="btn btn-primary upload-lbl">
            <Plus :size="15" />
            <span>上传第 1 集原片（MP4/MOV）</span>
            <input type="file" accept="video/*,.mp4,.mov,.mkv,.webm" hidden @change="handleUploadEpisode" />
          </label>
        </div>

        <template v-else>
          <!-- 四步切换栏 -->
          <div class="stage-tabs">
            <button class="stage-tab" :class="{ active: activeTab === 'ingest' }" @click="activeTab = 'ingest'">
              <span class="st-num">1</span>
              <span>原片、音轨与多模态拉片</span>
            </button>
            <button class="stage-tab" :class="{ active: activeTab === 'bible' }" @click="activeTab = 'bible'">
              <span class="st-num">2</span>
              <span>导演记忆与跨集资产圣经</span>
              <span class="st-badge">{{ lockedLooksCount + detail.scenes.filter(s => s.master_image_path).length }}</span>
            </button>
            <button class="stage-tab" :class="{ active: activeTab === 'segments' }" @click="activeTab = 'segments'">
              <span class="st-num">3</span>
              <span>分段视频编辑与提示词工作台</span>
              <span class="st-badge">{{ detail.segments.length }} 段</span>
            </button>
            <button class="stage-tab" :class="{ active: activeTab === 'export' }" @click="activeTab = 'export'">
              <span class="st-num">4</span>
              <span>混合音轨合成与导出</span>
            </button>
          </div>

          <!-- ─── Tab 1: 原片、音轨与多模态拉片 ─── -->
          <section v-if="activeTab === 'ingest'" class="stage-panel">
            <div class="ingest-grid">
              <div class="panel-card">
                <div class="box-head" style="margin-bottom: 8px">
                  <h3 style="margin: 0">原片信息 · 第 {{ ep.episode_no }} 集</h3>
                  <div v-if="ep.dubbed_video_path" class="seg-mini-switch">
                    <button
                      type="button"
                      class="btn btn-xs"
                      :class="ingestPreviewMode === 'dubbed' ? 'btn-primary' : 'btn-ghost'"
                      @click="ingestPreviewMode = 'dubbed'"
                    >
                      英文有声底片（已换音轨）
                    </button>
                    <button
                      type="button"
                      class="btn btn-xs"
                      :class="ingestPreviewMode === 'source' ? 'btn-primary' : 'btn-ghost'"
                      @click="ingestPreviewMode = 'source'"
                    >
                      中文原片
                    </button>
                  </div>
                </div>
                <video
                  v-if="ingestPreviewVideoPath"
                  :key="ingestPreviewVideoPath"
                  :src="remakeMediaUrl(ingestPreviewVideoPath)"
                  controls
                  class="preview-video"
                />
                <div class="meta-row">
                  <span>时长：<strong>{{ ep.duration_sec ? `${ep.duration_sec.toFixed(2)}s` : '-' }}</strong></span>
                  <span>分辨率：<strong>{{ ep.width || '-' }}×{{ ep.height || '-' }}</strong></span>
                  <span>画幅：<strong>{{ ep.aspect_ratio || '-' }}</strong></span>
                  <span v-if="ep.director_model_used">拉片模型：<code>{{ ep.director_model_used }}</code></span>
                </div>
                <div v-if="ep.episode_genre_and_tone" class="tone-box">
                  <strong>多模态识别题材与氛围：</strong>{{ ep.episode_genre_and_tone }}
                </div>

                <!-- 跨集衔接视觉对照卡 -->
                <div v-if="ep.continuity_link" class="cont-card">
                  <div class="cont-card-head">
                    <span class="cont-pill" :class="ep.continuity_link.mode">
                      {{ continuityModeLabel(ep.continuity_link.mode) }}
                    </span>
                    <span v-if="ep.continuity_link.reusedFromEpisodes?.length" class="reused-ep-tag">
                      跨集复用自 EP {{ ep.continuity_link.reusedFromEpisodes.join(', ') }}
                    </span>
                  </div>
                  <p class="cont-reason">{{ ep.continuity_link.reason }}</p>
                  <p v-if="ep.continuity_link.plotSummary" class="cont-summary"><strong>本集梗概：</strong>{{ ep.continuity_link.plotSummary }}</p>
                  <p v-if="ep.continuity_link.reusedAssetsSummary" class="cont-summary"><strong>资产复用：</strong>{{ ep.continuity_link.reusedAssetsSummary }}</p>
                  <div v-if="prevEpisodeLastFrame || ep.poster_path || ep.last_frame_path" class="cont-frames">
                    <div
                      v-if="prevEpisodeLastFrame"
                      class="cont-frame zoomable-box"
                      @click="openSingleLightbox(remakeMediaUrl(prevEpisodeLastFrame), `上集 EP${ep.episode_no - 1} 结尾尾帧`, '跨集衔接比对')"
                    >
                      <img :src="remakeMediaUrl(prevEpisodeLastFrame)" />
                      <em>上集尾帧</em>
                      <span class="zoom-icon"><ZoomIn :size="13" /></span>
                    </div>
                    <div
                      v-if="ep.first_frame_path || ep.poster_path"
                      class="cont-frame zoomable-box"
                      @click="openSingleLightbox(remakeMediaUrl(ep.first_frame_path || ep.poster_path), `本集 EP${ep.episode_no} 开场首帧`, '本集首帧')"
                    >
                      <img :src="remakeMediaUrl(ep.first_frame_path || ep.poster_path)" />
                      <em>本集首帧</em>
                      <span class="zoom-icon"><ZoomIn :size="13" /></span>
                    </div>
                    <div
                      v-if="ep.last_frame_path"
                      class="cont-frame zoomable-box"
                      @click="openSingleLightbox(remakeMediaUrl(ep.last_frame_path), `本集 EP${ep.episode_no} 结尾尾帧`, '留给下一集')"
                    >
                      <img :src="remakeMediaUrl(ep.last_frame_path)" />
                      <em>本集尾帧</em>
                      <span class="zoom-icon"><ZoomIn :size="13" /></span>
                    </div>
                  </div>
                </div>
              </div>

              <div class="panel-card">
                <h3>全模态导演配置、音轨与术语表</h3>
                <div class="director-picker-box">
                  <div class="box-lbl">全模态拉片导演模型（图 + 音联合理解）</div>
                  <div class="dir-model-cards">
                    <button
                      v-for="dm in detail.director_models"
                      :key="dm.id"
                      class="dir-model-card"
                      :class="{ active: projDirectorModel === dm.id }"
                      @click="selectDirectorModel(dm.id)"
                    >
                      <div class="dm-top">
                        <strong>{{ dm.shortLabel }}</strong>
                        <code>{{ dm.id }}</code>
                      </div>
                      <p>{{ dm.summary }}</p>
                    </button>
                  </div>
                </div>

                <div class="audio-status">
                  <div class="a-row">
                    <span>译制英文混音轨（英文人声 + 原BGM/音效）：</span>
                    <strong :class="{ ok: ep.dubbed_audio_path }">{{ ep.dubbed_audio_path ? '已就绪' : '待译制（点下方按钮一键换音轨）' }}</strong>
                  </div>
                  <div class="a-row">
                    <span>英文有声底片（替换原片音轨用于拆镜参考）：</span>
                    <strong :class="{ ok: ep.dubbed_video_path }">{{ ep.dubbed_video_path ? '已合成 · 拆镜自动使用' : '译制完成后自动合成' }}</strong>
                  </div>
                  <div class="a-row">
                    <span>对齐字幕台词：</span>
                    <strong :class="{ ok: ep.dub_cues.length }">{{ ep.dub_cues.length }} 句</strong>
                  </div>
                </div>

                <div class="action-row">
                  <button class="btn btn-primary" :disabled="isJobRunning" @click="handleRunDub">
                    <AudioWaveform :size="14" />
                    1. 一键 DramaDub 译制并替换原片英文音轨
                  </button>
                </div>

                <div class="upload-audio-grid">
                  <label class="mini-upload">
                    <span>上传译制音轨 (MP3/WAV)</span>
                    <input type="file" accept="audio/*,.mp3,.wav,.m4a" @change="e => handleUploadAudio(e, 'dubbed_audio')" />
                  </label>
                  <label class="mini-upload">
                    <span>上传去人声 BGM 轨</span>
                    <input type="file" accept="audio/*,.mp3,.wav,.m4a" @change="e => handleUploadAudio(e, 'bgm_audio')" />
                  </label>
                  <label class="mini-upload">
                    <span>上传外挂字幕 (.srt)</span>
                    <input type="file" accept=".srt,text/plain" @change="e => handleUploadAudio(e, 'srt')" />
                  </label>
                </div>

                <label class="f-item" style="margin-top: 12px">
                  <span>全剧跨集术语表（每行：中文名 = 英文名，强约束拉片人名统一）</span>
                  <textarea v-model="projGlossary" rows="4" class="f-textarea" @blur="saveProjectSettings" />
                </label>

                <div class="analyze-cta">
                  <label class="h-toggle" style="margin-bottom: 10px">
                    <input v-model="forceRetranscribe" type="checkbox" />
                    <span>重新拉片时强制用所选全模态导演重新听写对白时间轴</span>
                  </label>
                  <button class="btn btn-accent btn-lg" :disabled="isJobRunning" @click="handleAnalyze">
                    <Sparkles :size="16" />
                    {{ detail.segments.length ? '用当前全模态导演重新拉片（更新跨集记忆）' : '开始全模态多集记忆拉片' }}
                  </button>
                  <p class="cta-note">
                    自动回顾前序集导演记忆与上集尾帧，精准区分「无缝衔接 / 非衔接换场 / 闪回复用」，跨集锁定造型、场景、道具，并编译 1:1 可查图视频编辑提示词（不消耗视频生成费用）。
                  </p>
                </div>
              </div>
            </div>
          </section>

          <!-- ─── Tab 2: 导演记忆与跨集资产圣经 ─── -->
          <section v-if="activeTab === 'bible'" class="stage-panel">
            <!-- 2.0 拉片导演剧集记忆面板（Series Director Memory） -->
            <div class="memory-panel">
              <div class="memory-head">
                <div>
                  <h3>
                    <Brain :size="17" class="inline-icon" />
                    拉片导演剧集记忆（Series Director Memory）
                  </h3>
                  <p class="muted-text">
                    导演在分析第 1–N 集时持续沉淀全剧人物关系、多造型轨迹、场景地理、道具状态与逐集衔接关系；后续集拉片自动携带此记忆上下文。
                  </p>
                </div>
                <div class="mem-tabs">
                  <button class="mem-tab" :class="{ active: memSubTab === 'timeline' }" @click="memSubTab = 'timeline'">
                    逐集衔接时间轴 ({{ directorMemory?.episodeLogs?.length || 0 }})
                  </button>
                  <button class="mem-tab" :class="{ active: memSubTab === 'chars' }" @click="memSubTab = 'chars'">
                    人物档案 ({{ directorMemory?.characterMemories?.length || 0 }})
                  </button>
                  <button class="mem-tab" :class="{ active: memSubTab === 'scenes' }" @click="memSubTab = 'scenes'">
                    场景地理库 ({{ directorMemory?.sceneMemories?.length || 0 }})
                  </button>
                  <button class="mem-tab" :class="{ active: memSubTab === 'props' }" @click="memSubTab = 'props'">
                    道具演进 ({{ directorMemory?.propMemories?.length || 0 }})
                  </button>
                </div>
              </div>

              <div v-if="!directorMemory" class="mini-empty">
                尚未建立拉片导演记忆，请先在「步骤 1」执行第 1 集全模态拉片。
              </div>
              <template v-else>
                <div class="mem-premise-row">
                  <div class="mem-premise-card">
                    <span class="box-lbl">全剧主线剧情记忆</span>
                    <p>{{ directorMemory.seriesPremise || '自动归纳中…' }}</p>
                  </div>
                  <div class="mem-premise-card">
                    <span class="box-lbl">全剧统一视觉与光影规范</span>
                    <p>{{ directorMemory.visualStyleBible || '自动归纳中…' }}</p>
                  </div>
                </div>

                <!-- 逐集衔接时间轴 -->
                <div v-if="memSubTab === 'timeline'" class="mem-timeline">
                  <div v-for="log in directorMemory.episodeLogs" :key="log.episodeNo" class="mem-ep-card">
                    <div class="mem-ep-top">
                      <div class="mem-ep-left">
                        <strong class="ep-num-badge">EP {{ log.episodeNo }}</strong>
                        <span class="mem-ep-title">{{ log.title }}</span>
                        <span class="cont-pill" :class="log.continuityMode">{{ continuityModeLabel(log.continuityMode) }}</span>
                        <span v-if="log.reusedFromEpisodes?.length" class="reused-ep-tag">
                          复用 EP {{ log.reusedFromEpisodes.join(', ') }} 资产
                        </span>
                      </div>
                      <code class="dir-tag">{{ log.directorModel }}</code>
                    </div>
                    <p class="mem-line"><strong>衔接判定依据：</strong>{{ log.continuityReason }}</p>
                    <p v-if="log.reusedAssetsSummary" class="mem-line"><strong>跨集资产复用：</strong>{{ log.reusedAssetsSummary }}</p>
                    <p class="mem-line"><strong>剧情摘要：</strong>{{ log.plotSummary }}</p>
                    <div class="mem-state-pair">
                      <div><span>开场时空：</span>{{ log.openingState || '-' }}</div>
                      <div><span>结尾定格：</span>{{ log.endingState || '-' }}</div>
                    </div>
                  </div>
                </div>

                <!-- 人物关系与状态记忆 -->
                <div v-else-if="memSubTab === 'chars'" class="mem-grid">
                  <div v-for="cm in directorMemory.characterMemories" :key="cm.charKey" class="mem-card">
                    <div class="char-name-row">
                      <strong>{{ cm.name }}</strong>
                      <code>{{ cm.charKey }}</code>
                      <span v-if="cm.rolePosition" class="ep-tag">{{ cm.rolePosition }}</span>
                    </div>
                    <p v-if="cm.relationships" class="mem-line"><strong>关系网：</strong>{{ cm.relationships }}</p>
                    <p v-if="cm.originalVisualFingerprint" class="mem-line"><strong>原片识别指纹：</strong>{{ cm.originalVisualFingerprint }}</p>
                    <div class="mem-looks">
                      <span v-for="lk in cm.knownLooks" :key="lk.lookId" class="b-chip">
                        #{{ lk.lookId }} ({{ lk.label }}) · EP {{ lk.episodes.join(',') }}
                      </span>
                    </div>
                    <p class="mem-latest">最新状态 (EP{{ cm.latestState?.episodeNo }})：#{{ cm.latestState?.lookId }} · {{ cm.latestState?.condition || '正常' }}</p>
                  </div>
                </div>

                <!-- 场景地理库记忆 -->
                <div v-else-if="memSubTab === 'scenes'" class="mem-grid">
                  <div v-for="sm in directorMemory.sceneMemories" :key="sm.sceneKey" class="mem-card">
                    <div class="char-name-row">
                      <strong>{{ sm.name }}</strong>
                      <code>{{ sm.sceneKey }}</code>
                      <span class="ep-tag">EP {{ sm.episodes.join(', ') }}</span>
                    </div>
                    <p v-if="sm.spatialLayout" class="mem-line"><strong>空间布局：</strong>{{ sm.spatialLayout }}</p>
                    <p v-if="sm.lightingMood" class="mem-line"><strong>光影色温：</strong>{{ sm.lightingMood }}</p>
                  </div>
                </div>

                <!-- 道具演进记忆 -->
                <div v-else class="mem-grid">
                  <div v-for="pm in directorMemory.propMemories" :key="pm.propKey" class="mem-card">
                    <div class="char-name-row">
                      <strong>{{ pm.name }}</strong>
                      <code>{{ pm.propKey }}</code>
                      <span class="ep-tag">{{ pm.category }}</span>
                    </div>
                    <p v-if="pm.appearance" class="mem-line">{{ pm.appearance }}</p>
                    <div class="prop-hist">
                      <div v-for="h in pm.stateHistory" :key="h.episodeNo" class="prop-hist-row">
                        <span class="ep-tag">EP {{ h.episodeNo }}</span>
                        <strong>{{ h.status }}</strong>
                        <span>{{ h.notes }}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </template>
            </div>

            <!-- 2.1 资产圣经操作条 -->
            <div class="bible-toolbar">
              <div>
                <h3>全剧跨集资产圣经（点击任意图片均可高清放大查看）</h3>
                <p class="muted-text">自动选角会优先匹配资产库合适风格的现成演员，无合适角色则调用参考图生图生成标准角色三视图并录入资产库；全剧各场换装自动保持人脸一致、衣服贴合剧情，同步落入全剧资产与独立资产库。</p>
              </div>
              <div class="bible-toolbar-btns">
                <button class="btn btn-primary" :disabled="isJobRunning" @click="handleAutoCast">
                  <Sparkles :size="15" />
                  一键自动选角（库匹配 / 三视图入库）
                </button>
                <button class="btn btn-accent" :disabled="isJobRunning" @click="handlePrepareAssets">
                  <Wand2 :size="15" />
                  一键备齐缺失资产（已有自动复用）
                </button>
              </div>
            </div>

            <!-- 2.2 演员与跨集多造型定妆照 -->
            <div class="bible-section">
              <h4 class="sec-title">1. 演员与跨集锁定造型定妆照（char#look）</h4>
              <div v-if="!detail.characters.length" class="mini-empty">请先在「步骤 1」执行多模态拉片提取角色。</div>
              <div class="char-cards">
                <div v-for="ch in detail.characters" :key="ch.id" class="char-card">
                  <div class="char-top">
                    <div class="char-avatar-pair">
                      <div
                        class="av-box zoomable-box"
                        @click="ch.source_thumb_path && openSingleLightbox(remakeMediaUrl(ch.source_thumb_path), `${ch.name} · 原片参考帧`, '原片锚点', ch.original_visual_locator)"
                      >
                        <img v-if="ch.source_thumb_path" :src="remakeMediaUrl(ch.source_thumb_path)" />
                        <span v-else>原片</span>
                        <em>原片</em>
                        <span v-if="ch.source_thumb_path" class="zoom-icon"><ZoomIn :size="12" /></span>
                      </div>
                      <ArrowRight :size="14" class="muted-icon" />
                      <div
                        class="av-box target zoomable-box"
                        @click="ch.base_image_path && openSingleLightbox(remakeMediaUrl(ch.base_image_path), `${ch.name} · 演员库基础照`, '目标欧美演员')"
                      >
                        <img v-if="ch.base_image_path" :src="remakeMediaUrl(ch.base_image_path)" />
                        <span v-else>未选角</span>
                        <em>演员库</em>
                        <span v-if="ch.base_image_path" class="zoom-icon"><ZoomIn :size="12" /></span>
                      </div>
                    </div>
                    <div class="char-info">
                      <div class="char-name-row">
                        <strong>{{ ch.name }}</strong>
                        <code>{{ ch.char_key }}</code>
                        <span class="ep-tag">首现 EP {{ ch.first_episode_no }}</span>
                      </div>
                      <p class="loc-txt">{{ ch.original_visual_locator || '原片外貌待补充' }}</p>
                      <div class="char-actions">
                        <button
                          class="btn btn-accent btn-xs"
                          :disabled="isJobRunning || busyKey === `autocast_${ch.id}`"
                          title="优先匹配资产库合适风格现成角色；无合适风格则参考图生图生成三视图并入库，同时补齐该角色全剧剧情换装"
                          @click="handleAutoCastCharacter(ch.id, false)"
                        >
                          <Sparkles :size="12" />
                          {{ busyKey === `autocast_${ch.id}` ? '自动选角中…' : '自动选角' }}
                        </button>
                        <button
                          class="btn btn-ghost btn-xs"
                          :disabled="isJobRunning || busyKey === `autocast_${ch.id}`"
                          title="直接调用参考图生图按项目目标风格生成该角色标准三视图，并录入全局独立资产库"
                          @click="handleAutoCastCharacter(ch.id, true)"
                        >
                          <Wand2 :size="12" />
                          AI生成三视图入库
                        </button>
                        <button class="btn btn-primary btn-xs" @click="openAssetPicker('character_base', ch.id)">
                          <Users :size="12" />
                          从资产库选角
                        </button>
                        <label class="btn btn-ghost btn-xs upload-lbl">
                          <Volume2 :size="12" />
                          <span>{{ ch.voice_sample_path ? '替换样音' : '上传样音' }}</span>
                          <input type="file" accept="audio/*,.mp3,.wav,.m4a" hidden @change="e => handleUploadCharVoice(e, ch.id)" />
                        </label>
                      </div>
                      <audio v-if="ch.voice_sample_path" :src="remakeMediaUrl(ch.voice_sample_path)" controls class="mini-audio" />
                    </div>
                  </div>

                  <!-- 多造型定妆照网格 -->
                  <div class="looks-box">
                    <div class="looks-head">
                      <span>跨集锁定造型定妆照 ({{ ch.look_sheets.length }})</span>
                      <button class="btn btn-ghost btn-xs" @click="openNewLookModal(ch)">
                        <Plus :size="12" />
                        新增造型
                      </button>
                    </div>
                    <div class="looks-grid">
                      <div v-for="lk in ch.look_sheets" :key="lk.lookId" class="look-item">
                        <div
                          class="look-img-wrap zoomable-box"
                          @click="openLookLightbox(ch, lk)"
                        >
                          <img v-if="lk.imagePath" :src="remakeMediaUrl(lk.imagePath)" :alt="lk.label" />
                          <img v-else-if="lk.sourceRefPath" :src="remakeMediaUrl(lk.sourceRefPath)" class="dim-img" />
                          <div v-else class="look-placeholder">待定妆</div>
                          <span class="look-status" :class="{ locked: Boolean(lk.imagePath) }">
                            {{ lk.imagePath ? '已锁定' : '待定妆' }}
                          </span>
                          <span
                            v-if="lk.ark_asset"
                            class="look-ark-badge"
                            :class="`is-${String(lk.ark_asset.status || '').toLowerCase()}`"
                            :title="lk.ark_asset.asset_uri || lk.ark_asset.error_message || lk.ark_asset.ark_asset_id"
                          >
                            {{ lk.ark_asset.status === 'Active' ? '字节 Active' : lk.ark_asset.status === 'Processing' ? '字节审核中' : '字节失败' }}
                          </span>
                          <span v-if="lk.imagePath || lk.sourceRefPath" class="zoom-icon"><ZoomIn :size="13" /></span>
                        </div>
                        <div class="look-meta">
                          <strong>{{ lk.label }}</strong>
                          <code>{{ ch.char_key }}#{{ lk.lookId }}</code>
                          <span v-if="lk.outfitDesc" class="look-outfit" :title="lk.outfitDesc">{{ lk.outfitDesc }}</span>
                          <span class="used-eps">EP {{ (lk.usedEpisodes || [lk.createdInEpisodeNo]).join(', ') }}</span>
                        </div>
                        <div class="look-btns">
                          <button class="btn btn-ghost btn-xs" title="从资产库直接导入已做好的造型照" @click="openAssetPicker('character_look', ch.id, lk)">
                            资产库导入
                          </button>
                          <button class="btn btn-primary btn-xs" :disabled="busyKey === `look_${ch.id}_${lk.lookId}`" @click="handleGenerateLook(ch.id, lk)">
                            {{ busyKey === `look_${ch.id}_${lk.lookId}` ? '生成中…' : 'AI换装' }}
                          </button>
                          <template v-if="lk.imagePath">
                            <button
                              v-if="!lk.ark_asset || lk.ark_asset.status === 'Failed'"
                              class="btn btn-ghost btn-xs"
                              :disabled="busyKey === `ark_${ch.id}_${lk.lookId}`"
                              title="上传当前造型照至火山方舟私域素材库，变为 Active 后 Seedance 将自动使用 asset:// 引用"
                              @click="handleRemakeLookArkUpload(ch, lk, Boolean(lk.ark_asset))"
                            >
                              <UploadCloud :size="11" />
                              {{ busyKey === `ark_${ch.id}_${lk.lookId}` ? '上传中…' : '上传字节' }}
                            </button>
                            <button
                              v-else-if="lk.ark_asset.status === 'Processing'"
                              class="btn btn-ghost btn-xs"
                              :disabled="busyKey === `ark_${ch.id}_${lk.lookId}`"
                              @click="handleRemakeLookArkSync(ch, lk)"
                            >
                              <RefreshCw :size="11" />
                              同步字节
                            </button>
                            <button
                              v-else-if="lk.ark_asset.status === 'Active'"
                              class="btn btn-ghost btn-xs look-ark-del-btn"
                              :disabled="busyKey === `ark_${ch.id}_${lk.lookId}`"
                              :title="`已就绪 (${lk.ark_asset.asset_uri})，点击可删除云端释放额度`"
                              @click="handleRemakeLookArkDelete(ch, lk)"
                            >
                              <Trash2 :size="11" />
                              删云释额
                            </button>
                          </template>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 2.3 跨集场景母版 -->
            <div class="bible-section">
              <h4 class="sec-title">2. 跨集场景母版库（Scene Master Registry）</h4>
              <div class="scene-grid">
                <div v-for="sc in detail.scenes" :key="sc.id" class="scene-card">
                  <div class="scene-imgs">
                    <div
                      class="sc-img zoomable-box"
                      @click="sc.source_anchor_path && openSingleLightbox(remakeMediaUrl(sc.source_anchor_path), `${sc.name} · 原片锚点`, '原片场景帧', sc.lighting_mood)"
                    >
                      <img v-if="sc.source_anchor_path" :src="remakeMediaUrl(sc.source_anchor_path)" />
                      <div v-else class="look-placeholder">无原片帧</div>
                      <em>原片锚点</em>
                      <span v-if="sc.source_anchor_path" class="zoom-icon"><ZoomIn :size="13" /></span>
                    </div>
                    <div
                      class="sc-img zoomable-box"
                      @click="sc.master_image_path && openSingleLightbox(remakeMediaUrl(sc.master_image_path), `${sc.name} · 欧美场景母版`, '跨集场景母版', sc.en_prompt || sc.lighting_mood)"
                    >
                      <img v-if="sc.master_image_path" :src="remakeMediaUrl(sc.master_image_path)" />
                      <div v-else class="look-placeholder">待选/待生成</div>
                      <em>欧美母版</em>
                      <span v-if="sc.master_image_path" class="zoom-icon"><ZoomIn :size="13" /></span>
                    </div>
                  </div>
                  <div class="scene-meta">
                    <div class="char-name-row">
                      <strong>{{ sc.name }}</strong>
                      <code>{{ sc.scene_key }}</code>
                    </div>
                    <div class="scene-sub">
                      <span>首现 EP {{ sc.first_episode_no }}</span>
                      <span>·</span>
                      <span>复用 EP {{ sc.used_episodes.join(', ') }}</span>
                    </div>
                    <div class="look-btns">
                      <button class="btn btn-ghost btn-xs" @click="openAssetPicker('scene_master', sc.id)">资产库选场景</button>
                      <button class="btn btn-primary btn-xs" :disabled="busyKey === `scene_${sc.id}`" @click="handleGenerateScene(sc.id)">
                        {{ busyKey === `scene_${sc.id}` ? '生成中…' : (sc.master_image_path ? '重出母版' : 'AI出母版') }}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 2.4 跨集核心道具与生物资产 -->
            <div class="bible-section">
              <div class="sec-head-row">
                <h4 class="sec-title">3. 跨集核心道具与生物资产（Hero Props）</h4>
                <button class="btn btn-ghost btn-xs" @click="handleQuickAddProp">
                  <Plus :size="12" />
                  新增核心道具
                </button>
              </div>
              <div class="prop-grid">
                <div v-for="pr in detail.props" :key="pr.id" class="prop-card">
                  <div
                    class="prop-img zoomable-box"
                    @click="(pr.master_image_path || pr.source_crop_path) && openSingleLightbox(remakeMediaUrl(pr.master_image_path || pr.source_crop_path), `${pr.name} (${pr.prop_key})`, pr.master_image_path ? '跨集道具参考图' : '原片道具裁图', pr.state_notes || pr.description)"
                  >
                    <img v-if="pr.master_image_path" :src="remakeMediaUrl(pr.master_image_path)" />
                    <img v-else-if="pr.source_crop_path" :src="remakeMediaUrl(pr.source_crop_path)" class="dim-img" />
                    <div v-else class="look-placeholder">待出道具卡</div>
                    <span v-if="pr.master_image_path || pr.source_crop_path" class="zoom-icon"><ZoomIn :size="13" /></span>
                  </div>
                  <div class="prop-body">
                    <div class="char-name-row">
                      <strong>{{ pr.name }}</strong>
                      <span class="ep-tag">{{ pr.category }}</span>
                    </div>
                    <p class="loc-txt">{{ pr.state_notes || pr.description || '跨集锁定外观' }}</p>
                    <div class="look-btns">
                      <button class="btn btn-ghost btn-xs" @click="openAssetPicker('prop_master', pr.id)">资产库选图</button>
                      <button class="btn btn-primary btn-xs" :disabled="busyKey === `prop_${pr.id}`" @click="handleGenerateProp(pr.id)">
                        {{ busyKey === `prop_${pr.id}` ? '生成中…' : 'AI道具卡' }}
                      </button>
                      <button class="icon-del" @click="handleDeleteProp(pr.id)"><Trash2 :size="12" /></button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- ─── Tab 3: 成熟产品级分段视频编辑与提示词工作台 ─── -->
          <section v-if="activeTab === 'segments'" class="stage-panel seg-stage">
            <!-- 顶部工作台状态栏 -->
            <div class="seg-toolbar">
              <div class="seg-summary">
                <span>共 <strong>{{ detail.segments.length }}</strong> 段</span>
                <span class="sep">·</span>
                <span class="pill-mini spoken">开口对嘴 {{ spokenSegCount }} 段</span>
                <span class="pill-mini os">OS/空镜 {{ detail.segments.length - spokenSegCount }} 段</span>
                <span class="sep">|</span>
                <span>视频模型：<code>{{ detail.project.video_model }}</code> · <code>{{ projResolution }}</code></span>
                <span v-if="episodeMissingAssetCount > 0" class="warn-pill" title="部分已绑定的角色/场景/开口说话人尚未配置参考图或纯净样音，请点击右侧卡片补齐">
                  <AlertTriangle :size="12" />
                  {{ episodeMissingAssetCount }} 项待补参考图/样音
                </span>
              </div>
              <div class="toolbar-btns">
                <button class="btn btn-ghost btn-sm" :disabled="!detail.segments.length || recompiling" @click="handleRecompileEpisodePrompts">
                  <RefreshCw :size="13" :class="{ spin: recompiling }" />
                  重编译全集提示词
                </button>
                <a
                  v-if="detail.segments.length"
                  :href="remakeAPI.promptsMdUrl(detail.project.id, ep.id)"
                  download
                  class="btn btn-ghost btn-sm"
                >
                  <FileText :size="13" />
                  导出提示词 (.md)
                </a>
                <button
                  v-if="renderingSegCount > 0"
                  class="btn btn-danger-ghost btn-sm"
                  :disabled="stoppingRenders"
                  @click="handleStopEpisodeRenders"
                >
                  <Loader2 v-if="stoppingRenders" :size="13" class="spin" />
                  <Square v-else :size="12" />
                  停止全部渲染 ({{ renderingSegCount }})
                </button>
                <button
                  class="btn btn-accent btn-sm"
                  :disabled="!detail.segments.length || submittingBatch || (batchPendingSegIds.length === 0 && renderingSegCount > 0)"
                  @click="handleBatchGenerate"
                >
                  <Loader2 v-if="submittingBatch || (batchPendingSegIds.length === 0 && renderingSegCount > 0)" :size="13" class="spin" />
                  <Play v-else :size="13" />
                  {{
                    submittingBatch
                      ? '提交中…'
                      : (batchPendingSegIds.length === 0 && renderingSegCount > 0)
                        ? `队列渲染中 (${renderingSegCount}段)`
                        : renderingSegCount > 0
                          ? `批量渲染其余未入队分段 (${batchPendingSegIds.length})`
                          : '批量渲染未完成分段'
                  }}
                </button>
              </div>
            </div>

            <div v-if="!detail.segments.length" class="mini-empty">
              本集尚未完成拉片分段，请先在「步骤 1」执行全模态多集记忆拉片。
            </div>

            <div v-else class="seg-split">
              <!-- 左栏：专业时间轴胶片分段列表 -->
              <div class="seg-rail">
                <div
                  v-for="seg in detail.segments"
                  :key="seg.id"
                  class="seg-film-card"
                  :class="{ active: seg.id === activeSegId }"
                  @click="selectSegment(seg.id)"
                >
                  <div class="seg-film-thumb">
                    <img v-if="seg.contact_sheet_path" :src="remakeMediaUrl(seg.contact_sheet_path)" :alt="`Seg #${seg.segment_index}`" />
                    <div v-else class="seg-thumb-empty">#{{ seg.segment_index }}</div>
                    <span class="seg-idx-badge">#{{ String(seg.segment_index).padStart(2, '0') }}</span>
                    <span class="seg-dur-badge">{{ seg.duration_sec.toFixed(1) }}s</span>
                  </div>
                  <div class="seg-film-body">
                    <div class="seg-tc-row">
                      <span class="seg-time">{{ fmtTc(seg.start_sec) }} – {{ fmtTc(seg.end_sec) }}</span>
                      <span
                        v-if="activeTakeForSeg(seg.id)"
                        class="rendering-pill"
                        :title="`Take #${activeTakeForSeg(seg.id)!.id} 已在渲染队列中，禁止重复提交`"
                      >
                        <Loader2 :size="10" class="spin" />
                        {{ activeTakeForSeg(seg.id)!.status === 'queued' ? '排队中' : '渲染中' }}
                      </span>
                      <span v-else-if="segMissingCount(seg) > 0" class="seg-warn-dot" :title="`本段有 ${segMissingCount(seg)} 项参考素材未绑定`">!</span>
                      <span v-else-if="seg.adopted_take_id" class="ok-dot" title="已有采纳版本">✓</span>
                    </div>
                    <div class="seg-scene-row">
                      <span class="scene-chip">{{ sceneNameById(seg.primary_scene_id) }}</span>
                      <span v-if="seg.secondary_scene_id" class="scene-chip sec">+{{ sceneNameById(seg.secondary_scene_id) }}</span>
                    </div>
                    <div class="seg-item-badges">
                      <span v-if="seg.director_plan?.isUnmannedShot" class="mode-tag unmanned">无人空镜</span>
                      <span v-else class="mode-tag" :class="seg.audio_mode">
                        {{ seg.audio_mode === 'native_spoken' ? '原生对嘴' : 'OS/外配' }}
                      </span>
                      <span class="slot-stat">
                        {{ segSlotSummary(seg) }}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 右栏：单段产品级视频编辑精修工作台 -->
              <div v-if="activeSeg" class="seg-detail">
                <!-- 1. 分段头与子镜头切点栏 -->
                <div class="seg-detail-head">
                  <div class="seg-head-left">
                    <div class="seg-title-row">
                      <h3>第 {{ String(activeSeg.segment_index).padStart(2, '0') }} 段</h3>
                      <span class="tc-pill">{{ fmtTc(activeSeg.start_sec) }} – {{ fmtTc(activeSeg.end_sec) }} ({{ activeSeg.duration_sec.toFixed(2) }}s)</span>
                      <span v-if="activeSeg.director_plan?.directorModelUsed" class="model-mini">导演: {{ activeSeg.director_plan.directorModelUsed }}</span>
                    </div>
                    <p v-if="activeSeg.director_plan?.sceneTransitionNote" class="transition-note">
                      <Link2 :size="12" />
                      {{ activeSeg.director_plan.sceneTransitionNote }}
                    </p>
                    <div v-if="activeSeg.sub_shots?.length" class="subshot-strip">
                      <span class="subshot-lbl">子镜头切点 ({{ activeSeg.sub_shots.length }}):</span>
                      <span v-for="(sh, idx) in activeSeg.sub_shots" :key="idx" class="subshot-chip">
                        S{{ idx + 1 }} {{ fmtSubShotRange(sh, activeSeg) }}
                      </span>
                    </div>
                  </div>
                  <div class="seg-head-btns">
                    <select
                      v-model="segRefModeEdit"
                      class="h-select compact"
                      title="切换本段复刻模式（即时重编译提示词与参考素材槽位）"
                      @change="handleSegmentModeSwitch"
                    >
                      <option value="edit">视频编辑 (edit · 480p原片直改)</option>
                      <option value="reference">纯分镜复刻 (reference · 无原片)</option>
                    </select>
                    <select
                      v-model="segAudioModeEdit"
                      class="h-select compact"
                      title="切换本段说话与口型模式（即时重编译提示词）"
                      @change="handleSegmentModeSwitch"
                    >
                      <option value="native_spoken">开口对白（直接改语与嘴型）</option>
                      <option value="external_dub_os">OS/画外音/无台词（闭嘴外配）</option>
                    </select>
                    <button
                      class="btn btn-primary btn-sm"
                      :disabled="rerollingSeg || activeSegIsRendering"
                      :title="activeSegIsRendering ? `Take #${activeSegActiveTake?.id} 已在渲染队列中，请等待完成后再提交` : ''"
                      @click="handleRerollSegment()"
                    >
                      <Loader2 v-if="rerollingSeg || activeSegIsRendering" :size="13" class="spin" />
                      <Play v-else :size="13" />
                      {{
                        rerollingSeg
                          ? '提交中…'
                          : activeSegIsRendering
                            ? (activeSegActiveTake?.status === 'queued' ? '已在队列排队中…' : '正在渲染中…')
                            : (activeSegTakes.length ? '重抽此段' : '渲染此段')
                      }}
                    </button>
                  </div>
                </div>

                <!-- 2. ★ 核心模块：提示词参考素材 1:1 槽位对照栏 ★ -->
                <div class="slot-board">
                  <div class="slot-board-head">
                    <div class="slot-board-title">
                      <ImageIcon :size="15" class="accent-icon" />
                      <strong>提示词参考素材 1:1 槽位对照</strong>
                      <span class="slot-board-sub">提示词中的每个 <code>{{ isHappyWanActive ? '图N / 视频1 / 音频N' : '@图片N / @视频1 / @音频N' }}</code> 均严格对应下方实体素材，点击任意图片立即放大查看</span>
                    </div>
                    <span class="slot-count-pill">
                      {{ activeImageSlots.length }} 张参考图 · {{
                        activeVideoSlot
                          ? (activeVideoSlot.role === 'reference_video_dubbed'
                            ? '1 段 480p 英文有声底片（已换英语+原BGM/音效）'
                            : (activeVideoSlot.role === 'reference_video_with_audio' ? '1 段 480p 原声视频（含BGM/音效）' : '1 段 480p 静音视频'))
                          : '无参考视频'
                      }} · {{ activeAudioSlots.length }} 条样音
                    </span>
                  </div>

                  <!-- 参考图槽位卡片网格 -->
                  <div class="slot-cards-grid">
                    <div
                      v-for="(inp, idx) in activeImageSlots"
                      :key="`${inp.tag}_${inp.path}`"
                      class="slot-card"
                      :class="[slotRoleClass(inp.role), { highlighted: hoveredSlotTag === inp.tag }]"
                      @mouseenter="hoveredSlotTag = inp.tag"
                      @mouseleave="hoveredSlotTag = ''"
                    >
                      <div class="slot-card-top">
                        <span class="slot-tag-badge">{{ inp.tag }}</span>
                        <span class="slot-role-pill" :class="slotRoleClass(inp.role)">{{ slotRoleLabel(inp.role) }}</span>
                      </div>
                      <div class="slot-thumb zoomable-box" @click="openSegmentGalleryLightbox(idx)">
                        <img :src="remakeMediaUrl(inp.path)" :alt="inp.label" />
                        <span class="zoom-icon always"><ZoomIn :size="14" /></span>
                      </div>
                      <div class="slot-card-info">
                        <strong :title="inp.label">{{ inp.label }}</strong>
                        <span v-if="inp.subLabel" class="slot-sub" :title="inp.subLabel">{{ inp.subLabel }}</span>
                        <code v-if="inp.entityKey" class="slot-key">{{ inp.entityKey }}</code>
                      </div>
                    </div>

                    <!-- 参考视频槽位卡（原声保留BGM/音效 或 静音 -an） -->
                    <div
                      v-if="activeVideoSlot"
                      class="slot-card role-video"
                      :class="{ highlighted: hoveredSlotTag === activeVideoSlot.tag }"
                      @mouseenter="hoveredSlotTag = activeVideoSlot.tag"
                      @mouseleave="hoveredSlotTag = ''"
                    >
                      <div class="slot-card-top">
                        <span class="slot-tag-badge vid">{{ activeVideoSlot.tag }}</span>
                        <span class="slot-role-pill role-video">
                          {{
                            activeVideoSlot.role === 'reference_video_dubbed'
                              ? '英文有声底片 · 锁音色+原BGM'
                              : (activeVideoSlot.role === 'reference_video_with_audio' ? '原声视频 · 含BGM/音效' : '静音视频 -an')
                          }}
                        </span>
                      </div>
                      <div class="slot-thumb video-slot-preview" @click="scrollToSourcePlayer">
                        <img v-if="activeSeg.contact_sheet_path" :src="remakeMediaUrl(activeSeg.contact_sheet_path)" />
                        <div class="play-badge"><Film :size="18" /></div>
                      </div>
                      <div class="slot-card-info">
                        <strong>{{ activeVideoSlot.label }}</strong>
                        <span class="slot-sub">{{ activeVideoSlot.subLabel }}</span>
                      </div>
                    </div>

                    <!-- 参考音色样音槽位卡 -->
                    <div
                      v-for="aud in activeAudioSlots"
                      :key="`${aud.tag}_${aud.path}`"
                      class="slot-card role-audio"
                      :class="{ highlighted: hoveredSlotTag === aud.tag }"
                      @mouseenter="hoveredSlotTag = aud.tag"
                      @mouseleave="hoveredSlotTag = ''"
                    >
                      <div class="slot-card-top">
                        <span class="slot-tag-badge aud">{{ aud.tag }}</span>
                        <span class="slot-role-pill role-audio">角色样音</span>
                      </div>
                      <div class="slot-audio-box">
                        <Volume2 :size="20" class="accent-icon" />
                        <audio :src="remakeMediaUrl(aud.path)" controls class="slot-audio-player" />
                      </div>
                      <div class="slot-card-info">
                        <strong>{{ aud.label }}</strong>
                        <span class="slot-sub">{{ aud.subLabel }}</span>
                      </div>
                    </div>
                  </div>

                  <!-- 缺失参考素材告警条（可直接在分段页一键补绑！） -->
                  <div v-if="activeMissingAssets.length" class="missing-strip">
                    <div class="missing-head">
                      <AlertTriangle :size="14" />
                      <span>本段有 {{ activeMissingAssets.length }} 项已绑定资产尚未配置目标图/样音（当前未分配槽位）：</span>
                    </div>
                    <div class="missing-chips">
                      <div v-for="(mw, i) in activeMissingAssets" :key="`${mw.role}_${mw.entityId}_${i}`" class="missing-chip">
                        <span><strong>{{ mw.label }}</strong> · {{ mw.reason }}</span>
                        <button v-if="mw.role !== 'voice'" class="btn btn-primary btn-xs" @click="openPickerForMissingAsset(mw)">
                          从资产库绑定
                        </button>
                        <button v-else class="btn btn-ghost btn-xs" @click="activeTab = 'bible'">
                          去绑定样音
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- 3. 原片画音证据 + 本段资产快捷调节 & 导演拉片精析 -->
                <div class="seg-evidence-grid">
                  <!-- 左：原片输入切片（原声或静音）+ 3×3 分镜拼图（点击放大） -->
                  <div ref="sourcePlayerCardRef" class="seg-box media-card">
                    <div class="box-head">
                      <span class="box-lbl">
                        {{
                          activeSourceAudioKind === 'dubbed'
                            ? '原片 480p 英文有声切片（已换英语人声+原BGM/音效）与 3×3 分镜拼图'
                            : (activeSourceAudioKind === 'source'
                              ? '原片 480p 原声切片（保留原BGM/音效）与 3×3 分镜拼图'
                              : '原片 480p 静音切片（-an）与 3×3 分镜拼图')
                        }}
                      </span>
                      <button
                        v-if="activeSeg.contact_sheet_path"
                        class="btn btn-ghost btn-xs"
                        @click="openContactSheetLightbox"
                      >
                        <ZoomIn :size="12" />
                        放大看 9 宫格
                      </button>
                    </div>
                    <div class="media-pair">
                      <div class="player-wrap">
                        <video
                          v-if="activeSourcePreviewPath"
                          :key="activeSourcePreviewPath"
                          :src="remakeMediaUrl(activeSourcePreviewPath)"
                          controls
                          class="seg-video-compact"
                        />
                        <span class="media-cap">
                          {{
                            activeSourceAudioKind === 'dubbed'
                              ? '英文有声底片 · 已换英语人声+原BGM'
                              : (activeSourceAudioKind === 'source' ? '原声输入 · 含原BGM与音效' : '静音原片 (-an)')
                          }} ({{ activeSeg.duration_sec.toFixed(1) }}s)
                        </span>
                      </div>
                      <div
                        v-if="activeSeg.contact_sheet_path"
                        class="sheet-wrap zoomable-box"
                        @click="openContactSheetLightbox"
                      >
                        <img :src="remakeMediaUrl(activeSeg.contact_sheet_path)" alt="3x3 分镜拼图" class="sheet-img" />
                        <span class="zoom-icon always"><ZoomIn :size="14" /></span>
                        <span class="media-cap">3×3 分镜拼图（点击高清放大）</span>
                      </div>
                    </div>
                  </div>

                  <!-- 右：场景/造型/道具快捷调节 + 导演拉片逐镜节拍 -->
                  <div class="seg-box director-card">
                    <div class="box-head">
                      <span class="box-lbl">本段绑定调节（改动后立即重编译提示词与槽位）</span>
                    </div>

                    <div class="quick-bind-grid">
                      <label class="qb-item">
                        <span>主场景母版</span>
                        <select v-model="segPrimarySceneIdEdit" class="h-select compact" @change="saveSegmentConfig">
                          <option :value="null">（未指定场景）</option>
                          <option v-for="sc in detail.scenes" :key="sc.id" :value="sc.id">
                            {{ sc.name }} {{ sc.master_image_path ? '✓' : '(待绑定图)' }}
                          </option>
                        </select>
                      </label>
                      <label class="qb-item">
                        <span>副场景（跨空间/闪回可选）</span>
                        <select v-model="segSecondarySceneIdEdit" class="h-select compact" @change="saveSegmentConfig">
                          <option :value="null">无副场景</option>
                          <option v-for="sc in detail.scenes" :key="sc.id" :value="sc.id">
                            {{ sc.name }} {{ sc.master_image_path ? '✓' : '(待绑定图)' }}
                          </option>
                        </select>
                      </label>
                    </div>

                    <div v-if="segActiveCharsEdit.length" class="qb-chars">
                      <span class="qb-sub-lbl">出镜角色与锁定造型</span>
                      <div v-for="(ac, idx) in segActiveCharsEdit" :key="ac.characterId" class="bind-row">
                        <strong class="char-lbl">{{ charNameById(ac.characterId) }}</strong>
                        <select v-model="segActiveCharsEdit[idx].lookId" class="h-select compact" @change="saveSegmentConfig">
                          <option value="base">基础演员照 (base)</option>
                          <option v-for="lk in charLooksById(ac.characterId)" :key="lk.lookId" :value="lk.lookId">
                            {{ lk.label }} ({{ lk.imagePath ? '已定妆' : '待定妆' }})
                          </option>
                        </select>
                      </div>
                    </div>

                    <div v-if="detail.props.length" class="qb-props">
                      <span class="qb-sub-lbl">本段出镜核心道具（点击开关）</span>
                      <div class="prop-toggle-list">
                        <button
                          v-for="pr in detail.props"
                          :key="pr.id"
                          class="prop-chip-btn"
                          :class="{ active: segActivePropIdsEdit.includes(pr.id) }"
                          @click="toggleSegProp(pr.id)"
                        >
                          <span>{{ pr.name }}</span>
                          <em v-if="!pr.master_image_path" class="no-img-dot" title="尚无道具图卡">○</em>
                        </button>
                      </div>
                    </div>

                    <!-- 导演逐镜拉片解读 -->
                    <div v-if="activeSeg.director_plan" class="beats-panel">
                      <div class="qb-sub-lbl" style="margin-top: 10px">导演拉片精析与逐镜画面节拍</div>
                      <p v-if="activeSeg.director_plan.actionSummary" class="dir-summary">{{ activeSeg.director_plan.actionSummary }}</p>
                      <ol v-if="activeSeg.director_plan.shotBeats?.length" class="beat-list">
                        <li v-for="(bt, bi) in activeSeg.director_plan.shotBeats" :key="bi">{{ bt }}</li>
                      </ol>
                      <div class="dir-tags-row">
                        <span v-if="activeSeg.director_plan.visualToneShifts" class="dir-kv"><strong>色调：</strong>{{ activeSeg.director_plan.visualToneShifts }}</span>
                        <span v-if="activeSeg.director_plan.audioAtmosphere" class="dir-kv"><strong>声底：</strong>{{ activeSeg.director_plan.audioAtmosphere }}</span>
                        <span v-if="activeSeg.director_plan.chineseTextToErase" class="dir-kv"><strong>抹除文字：</strong>{{ activeSeg.director_plan.chineseTextToErase }}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- 4. 对白与等拍英文口型编辑表 -->
                <div class="seg-box" style="margin-top: 12px">
                  <div class="box-head">
                    <span class="box-lbl">对白归属与等拍英文口型工作表 ({{ segDialoguesEdit.length }} 句)</span>
                    <button v-if="segDialoguesEdit.length" class="btn btn-ghost btn-xs" @click="saveSegmentConfig">保存台词并重编译</button>
                  </div>
                  <div v-if="!segDialoguesEdit.length" class="mini-empty compact">本段无对白（纯动作/氛围/空镜段）。</div>
                  <div v-else class="dlg-table-wrap">
                    <table class="dlg-table">
                      <thead>
                        <tr>
                          <th style="width: 96px">时间码</th>
                          <th style="width: 112px">说话人 / 口型</th>
                          <th style="width: 24%">原片台词</th>
                          <th>等拍口型英文（喂给视频模型对嘴）</th>
                          <th style="width: 110px">语速节拍</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="(ln, idx) in segDialoguesEdit" :key="`${ln.id}_${idx}`">
                          <td class="mono-cell">
                            {{ Math.max(0, ln.startSec - activeSeg.start_sec).toFixed(1) }}–{{ Math.min(activeSeg.duration_sec, ln.endSec - activeSeg.start_sec).toFixed(1) }}s
                          </td>
                          <td>
                            <div class="spk-cell">
                              <strong>{{ ln.speaker }}</strong>
                              <span class="dlg-tag" :class="ln.mode === 'os' || ln.visibility === 'offscreen' ? 'os' : (ln.visibility === 'partial_offscreen' ? 'partial' : 'spoken')">
                                {{ dlgVisibilityLabel(ln) }}
                              </span>
                            </div>
                          </td>
                          <td class="src-cell">
                            <div>{{ ln.sourceText || '-' }}</div>
                            <small v-if="ln.emotion" class="emo-note">情绪：{{ ln.emotion }}</small>
                          </td>
                          <td>
                            <input v-model="segDialoguesEdit[idx].isochronicText" class="f-input" @blur="saveSegmentConfig" />
                          </td>
                          <td>
                            <span class="pace-pill" :class="dialoguePace(ln).level">
                              {{ dialoguePace(ln).text }}
                            </span>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>

                <!-- 5. ★ 核心模块：交互式分镜视频编辑提示词工作台 ★ -->
                <div class="seg-box prompt-workbench" style="margin-top: 12px">
                  <div class="box-head">
                    <div class="pw-head-left">
                      <span class="box-lbl">分镜视频编辑提示词工作台</span>
                      <div class="pw-mode-switch">
                        <button class="pw-tab" :class="{ active: promptViewMode === 'annotated' }" @click="promptViewMode = 'annotated'">
                          <Eye :size="12" />
                          可视化对照（可点图标签放大）
                        </button>
                        <button class="pw-tab" :class="{ active: promptViewMode === 'raw' }" @click="promptViewMode = 'raw'">
                          <Code2 :size="12" />
                          源码编辑
                        </button>
                      </div>
                      <span v-if="activeSeg.prompt_override" class="override-pill">已手动覆盖</span>
                    </div>
                    <div class="pw-head-btns">
                      <span class="char-cnt">{{ segPromptEdit.length }} 字</span>
                      <button class="btn btn-ghost btn-xs" @click="copyActivePrompt">
                        <Copy :size="12" />
                        复制
                      </button>
                      <button v-if="activeSeg.prompt_override" class="btn btn-ghost btn-xs" @click="resetPromptOverride">
                        恢复自动编译
                      </button>
                      <button v-if="promptViewMode === 'raw'" class="btn btn-primary btn-xs" @click="saveSegmentConfig">
                        保存覆盖
                      </button>
                    </div>
                  </div>

                  <!-- 可视化对照视图：将提示词中的 @图片N / 图N / @视频1 / @音频N 渲染为可点击缩略图芯片！ -->
                  <div v-if="promptViewMode === 'annotated'" class="annotated-prompt">
                    <div
                      v-for="(lineTokens, li) in annotatedPromptLines"
                      :key="li"
                      class="ap-line"
                      :class="{ 'ap-section': lineTokens.isHeader }"
                    >
                      <template v-for="(tok, ti) in lineTokens.tokens" :key="ti">
                        <span v-if="tok.type === 'text'">{{ tok.text }}</span>
                        <button
                          v-else-if="tok.slot?.kind === 'image'"
                          type="button"
                          class="ref-chip img-chip"
                          :class="[slotRoleClass(tok.slot.role), { highlighted: hoveredSlotTag === tok.slot.tag }]"
                          :title="`点击放大查看：${tok.slot.label}`"
                          @mouseenter="hoveredSlotTag = tok.slot.tag"
                          @mouseleave="hoveredSlotTag = ''"
                          @click="openLightboxForTag(tok.slot.tag)"
                        >
                          <img :src="remakeMediaUrl(tok.slot.path)" class="chip-thumb" />
                          <span class="chip-tag">{{ tok.text }}</span>
                          <span class="chip-name">{{ tok.slot.label }}</span>
                        </button>
                        <button
                          v-else-if="tok.slot?.kind === 'video'"
                          type="button"
                          class="ref-chip vid-chip"
                          :class="{ highlighted: hoveredSlotTag === tok.slot.tag }"
                          @mouseenter="hoveredSlotTag = tok.slot.tag"
                          @mouseleave="hoveredSlotTag = ''"
                          @click="scrollToSourcePlayer"
                        >
                          <Film :size="11" />
                          <span class="chip-tag">{{ tok.text }}</span>
                          <span class="chip-name">静音原片</span>
                        </button>
                        <span
                          v-else-if="tok.slot?.kind === 'audio'"
                          class="ref-chip aud-chip"
                          :class="{ highlighted: hoveredSlotTag === tok.slot.tag }"
                          @mouseenter="hoveredSlotTag = tok.slot.tag"
                          @mouseleave="hoveredSlotTag = ''"
                        >
                          <Volume2 :size="11" />
                          <span class="chip-tag">{{ tok.text }}</span>
                          <span class="chip-name">{{ tok.slot.label }}</span>
                        </span>
                        <span v-else class="ref-chip unknown-chip">{{ tok.text }}</span>
                      </template>
                    </div>
                  </div>

                  <!-- 纯文本编辑视图 -->
                  <textarea v-else v-model="segPromptEdit" rows="12" class="f-textarea mono" />

                  <div class="reroll-bar">
                    <input v-model="rerollHint" class="f-input" :disabled="activeSegIsRendering" placeholder="可选微调指令（点击单段渲染/重抽时附加到本次提示词末尾…）" />
                    <select
                      v-model="segRefModeEdit"
                      class="h-select compact"
                      :disabled="activeSegIsRendering"
                      @change="handleSegmentModeSwitch"
                    >
                      <option value="edit">视频编辑 (edit)</option>
                      <option value="reference">纯分镜复刻 (reference)</option>
                    </select>
                    <button
                      class="btn btn-accent btn-sm"
                      :disabled="rerollingSeg || activeSegIsRendering"
                      :title="activeSegIsRendering ? `Take #${activeSegActiveTake?.id} 已在渲染队列中，请等待完成后再提交` : ''"
                      @click="handleRerollSegment()"
                    >
                      <Loader2 v-if="rerollingSeg || activeSegIsRendering" :size="13" class="spin" />
                      {{
                        rerollingSeg
                          ? '提交中…'
                          : activeSegIsRendering
                            ? (activeSegActiveTake?.status === 'queued' ? '队列排队中…' : '正在渲染中…')
                            : '单段渲染/重抽'
                      }}
                    </button>
                  </div>
                </div>

                <!-- 6. 折叠式渲染版本抽屉 -->
                <div class="takes-drawer">
                  <button class="drawer-toggle" @click="takesExpanded = !takesExpanded">
                    <div class="drawer-left">
                      <ChevronDown :size="15" :class="{ rotated: !takesExpanded }" />
                      <strong>渲染版本记录 ({{ activeSegTakes.length }})</strong>
                      <span v-if="!activeSegTakes.length" class="muted-text">当前仅完成拉片与提示词编译，点击上方按钮按需发起生成</span>
                    </div>
                  </button>
                  <div v-if="takesExpanded" class="takes-body">
                    <div v-if="!activeSegTakes.length" class="mini-empty compact">暂无视频渲染记录。</div>
                    <div v-for="tk in activeSegTakes" :key="tk.id" class="take-card" :class="{ adopted: activeSeg.adopted_take_id === tk.id }">
                      <div class="take-head">
                        <div class="take-badges">
                          <strong>Take #{{ tk.id }}</strong>
                          <span class="tk-tag" :class="tk.status">{{ takeStatusLabel(tk.status) }}</span>
                          <span class="model-chip">{{ tk.video_model_actual || tk.video_model_requested }} · {{ tk.reference_mode_actual }}</span>
                          <span v-if="activeSeg.adopted_take_id === tk.id" class="adopted-chip">当前已采纳</span>
                        </div>
                        <div class="take-actions">
                          <button v-if="tk.status === 'completed' && activeSeg.adopted_take_id !== tk.id" class="btn btn-primary btn-xs" @click="handleAdoptTake(tk.id)">
                            采纳此版
                          </button>
                          <a v-if="tk.norm_video_path" :href="remakeMediaUrl(tk.norm_video_path)" download class="btn btn-ghost btn-xs">下载分段</a>
                        </div>
                      </div>
                      <p v-if="tk.error_msg" class="err-note">错误：{{ tk.error_msg }}</p>
                      <div v-if="tk.status === 'completed'" class="take-body">
                        <video :src="remakeMediaUrl(tk.norm_video_path || tk.raw_video_path)" controls class="take-video" />
                        <div class="qa-col">
                          <div class="qa-box">
                            <div class="qa-title">导出音轨选择</div>
                            <div class="choice-row">
                              <button class="choice-btn" :class="{ active: tk.audio_track_choice === 'native' }" @click="handleSetAudioChoice(tk.id, 'native')">
                                原生对嘴 + 原片BGM（默认）
                              </button>
                              <button class="choice-btn" :class="{ active: tk.audio_track_choice === 'external_dub' }" @click="handleSetAudioChoice(tk.id, 'external_dub')">
                                外部译制音轨（可选）
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- ─── Tab 4: 混合音轨合成与导出 ─── -->
          <section v-if="activeTab === 'export'" class="stage-panel">
            <div class="export-grid">
              <div class="panel-card">
                <h3>整集音轨合成与导出</h3>
                <p class="muted-text">
                  默认采用「原生对嘴 + 原片去人声 BGM」（暂不用外部译制音轨），保留模型原生对嘴人声并自动侧链混入原片 BGM 无缝拼接整集，同时自动提取成片尾帧传递给下一集。
                </p>
                <div class="meta-row" style="margin: 12px 0">
                  <span>已采纳分段：<strong>{{ adoptedCount }} / {{ detail.segments.length }}</strong></span>
                </div>
                <label class="h-toggle" style="margin-bottom: 14px">
                  <input v-model="exportBurnSubtitles" type="checkbox" />
                  <span>硬压画面英文字幕（不勾选则封装无损软字幕 + 独立 .srt）</span>
                </label>
                <div class="action-row">
                  <button class="btn btn-accent btn-lg" :disabled="exporting || adoptedCount < detail.segments.length || !detail.segments.length" @click="handleExportEpisode">
                    <Download :size="16" />
                    {{ exporting ? '正在合成导出…' : '一键合成整集 MP4 + 独立分段' }}
                  </button>
                  <a v-if="ep.export_path" :href="remakeMediaUrl(ep.export_path)" download class="btn btn-primary">下载整集 MP4</a>
                  <a v-if="ep.export_srt_path" :href="remakeMediaUrl(ep.export_srt_path)" download class="btn btn-ghost">下载 SRT</a>
                  <a v-if="ep.export_path" :href="remakeAPI.bundleZipUrl(detail.project.id, ep.id)" class="btn btn-ghost">下载全套资产包 ZIP</a>
                </div>
              </div>

              <div class="panel-card">
                <h3>整集复刻成品预览</h3>
                <video v-if="ep.export_path" :src="remakeMediaUrl(ep.export_path)" controls class="preview-video" />
                <div v-else class="mini-empty">完成全部渲染分段并点击左侧合成后，即可在此试看成品。</div>
              </div>
            </div>
          </section>
        </template>
      </main>
    </div>

    <!-- 跨模块资产库统一选择器弹窗（支持点大图预览后一键导入） -->
    <div v-if="picker.open" class="modal-mask" @click.self="picker.open = false">
      <div class="picker-modal">
        <div class="picker-head">
          <h3>{{ pickerTitle }}</h3>
          <button class="btn btn-ghost btn-xs" @click="picker.open = false">关闭</button>
        </div>
        <div class="picker-filters">
          <select v-model="picker.roleFilter" class="h-select">
            <option value="ALL">全部类型</option>
            <option v-for="r in ['女主', '男主', '女反', '男反', '女配', '男配', '场景', '道具']" :key="r" :value="r">{{ r }}</option>
          </select>
          <select v-model="picker.seriesFilter" class="h-select">
            <option value="ALL">全部剧目</option>
            <option v-for="s in castSeriesOptions" :key="s" :value="s">{{ s }}</option>
          </select>
          <input v-model.trim="picker.search" class="f-input" placeholder="搜索名称/标签/服装…" />
        </div>
        <div class="picker-grid">
          <div v-for="a in filteredCastAssets" :key="a.id" class="picker-card" @click="confirmPickAsset(a)">
            <div class="picker-img-wrap">
              <img :src="a.image_url" :alt="a.name" class="picker-img" />
              <button
                type="button"
                class="picker-zoom-btn"
                title="放大预览原图"
                @click.stop="openSingleLightbox(a.image_url, `${a.name}${a.variant_label ? ' · ' + a.variant_label : ''}`, a.role, a.outfit || a.notes)"
              >
                <ZoomIn :size="13" />
              </button>
            </div>
            <div class="picker-info">
              <strong>{{ a.name }} <span v-if="a.variant_label" class="var-lbl">· {{ a.variant_label }}</span></strong>
              <div class="picker-sub">
                <span>{{ a.role }}</span>
                <span v-if="a.series">· {{ a.series }}</span>
                <span v-if="a.voice_audio_path" class="voice-ok">含音色</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 新增角色造型弹窗 -->
    <div v-if="newLookModal.open" class="modal-mask" @click.self="newLookModal.open = false">
      <div class="modal-box">
        <h3>为「{{ newLookModal.charName }}」新增跨集锁定造型</h3>
        <div class="form-col">
          <label class="f-item">
            <span>造型标识（英文蛇形，如 ocean_surfwear / mansion_casual）</span>
            <input v-model.trim="newLookModal.lookId" class="f-input" placeholder="ocean_surfwear" />
          </label>
          <label class="f-item">
            <span>造型中文名</span>
            <input v-model.trim="newLookModal.label" class="f-input" placeholder="白蓝冲浪防晒服套装" />
          </label>
          <label class="f-item">
            <span>服装精确描述（色号/剪裁/伤痕状态）</span>
            <textarea v-model.trim="newLookModal.outfitDesc" rows="3" class="f-textarea" placeholder="白色拉链长袖冲浪防晒服、深蓝高腰冲浪裤…" />
          </label>
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="newLookModal.open = false">取消</button>
          <button class="btn btn-primary" :disabled="!newLookModal.label || busyKey === 'new_look'" @click="submitNewLook">
            {{ busyKey === 'new_look' ? 'AI换装生成中…' : 'AI 换装生成并锁定' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 全站统一高清参考图放大灯箱 -->
    <RemakeImageLightbox
      v-model:open="lightbox.open"
      :items="lightbox.items"
      :initial-index="lightbox.initialIndex"
    />
  </div>
</template>

<script setup lang="ts">
import {
  AlertTriangle, ArrowLeft, ArrowRight, AudioWaveform, Brain, ChevronDown, Code2, Copy, Download,
  Eye, FileText, Film, Image as ImageIcon, Link2, Loader2, Play, Plus, RefreshCw,
  Sparkles, Square, Trash2, UploadCloud, Users, Volume2, Wand2, ZoomIn,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import RemakeImageLightbox, { type LightboxImageItem } from '~/components/remake/RemakeImageLightbox.vue'
import { castAssetsAPI, type CastAssetItem } from '~/composables/useCastAssetsApi'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'
import {
  remakeAPI,
  remakeMediaUrl,
  type CompiledRemakeSlotInput,
  type EpisodeContinuityMode,
  type RemakeCharacterItem,
  type RemakeDialogueLine,
  type RemakeLookAsset,
  type RemakeMissingAssetWarning,
  type RemakeProjectDetail,
  type RemakeSegmentItem,
  type RemakeTakeItem,
} from '~/composables/useRemakeApi'

const route = useRoute()
const projectId = computed(() => Number(route.params.id))

const detail = ref<RemakeProjectDetail | null>(null)
const activeEpisodeId = ref<number | null>(null)
const activeTab = ref<'ingest' | 'bible' | 'segments' | 'export'>('segments')
const memSubTab = ref<'timeline' | 'chars' | 'scenes' | 'props'>('timeline')
const activeSegId = ref<number | null>(null)
const promptViewMode = ref<'annotated' | 'raw'>('annotated')
const hoveredSlotTag = ref('')
const takesExpanded = ref(false)
const sourcePlayerCardRef = ref<HTMLElement | null>(null)

const projDirectorModel = ref('seed-2-2-turbo-261215')
const projModel = ref('happywan')
const projRefMode = ref<'edit' | 'reference'>('edit')
const projEditAudioMode = ref<'dubbed' | 'silent' | 'source'>('dubbed')
const ingestPreviewMode = ref<'dubbed' | 'source'>('dubbed')
const projResolution = ref<'480p' | '720p' | '1080p'>('480p')
const projAudioStrategy = ref<'hybrid_native_spoken' | 'native_all' | 'external_dub_all'>('native_all')
const projConcurrency = ref<number>(4)
const projGlossary = ref('')
const forceRetranscribe = ref(false)

const segPromptEdit = ref('')
const segRefModeEdit = ref<'edit' | 'reference'>('edit')
const segAudioModeEdit = ref<'native_spoken' | 'external_dub_os'>('external_dub_os')
const segPrimarySceneIdEdit = ref<number | null>(null)
const segSecondarySceneIdEdit = ref<number | null>(null)
const segActiveCharsEdit = ref<Array<{ characterId: number; charKey: string; lookId: string; originalLocator: string }>>([])
const segActivePropIdsEdit = ref<number[]>([])
const segDialoguesEdit = ref<RemakeDialogueLine[]>([])
const rerollHint = ref('')
const rerollingSeg = ref(false)
const recompiling = ref(false)
const submittingBatch = ref(false)
const stoppingRenders = ref(false)
const exporting = ref(false)
const exportBurnSubtitles = ref(false)
const busyKey = ref('')

// 全局高清图片灯箱状态
const lightbox = reactive<{ open: boolean; items: LightboxImageItem[]; initialIndex: number }>({
  open: false,
  items: [],
  initialIndex: 0,
})

function openSingleLightbox(src: string, title: string, roleLabel?: string, meta?: string, tag?: string) {
  if (!src) return
  lightbox.items = [{ src, title, roleLabel, meta, tag }]
  lightbox.initialIndex = 0
  lightbox.open = true
}

function openLookLightbox(ch: RemakeCharacterItem, lk: RemakeLookAsset) {
  const gallery: LightboxImageItem[] = []
  let targetIdx = 0
  for (const item of ch.look_sheets) {
    const p = item.imagePath || item.sourceRefPath
    if (!p) continue
    if (item.lookId === lk.lookId) targetIdx = gallery.length
    gallery.push({
      src: remakeMediaUrl(p),
      tag: `${ch.char_key}#${item.lookId}`,
      roleLabel: item.imagePath ? '跨集锁定造型定妆照' : '原片造型参考帧',
      title: `${ch.name} · ${item.label}`,
      subtitle: `EP ${(item.usedEpisodes || [item.createdInEpisodeNo]).join(', ')}`,
      meta: item.outfitDesc,
    })
  }
  if (!gallery.length) return
  lightbox.items = gallery
  lightbox.initialIndex = targetIdx
  lightbox.open = true
}

// 资产库缓存与弹窗状态
const castAssets = ref<CastAssetItem[]>([])
const picker = reactive({
  open: false,
  targetKind: '' as 'character_base' | 'character_look' | 'scene_master' | 'prop_master',
  targetId: 0,
  targetLook: null as RemakeLookAsset | null,
  roleFilter: 'ALL',
  seriesFilter: 'ALL',
  search: '',
})

const newLookModal = reactive({
  open: false,
  charId: 0,
  charName: '',
  lookId: '',
  label: '',
  outfitDesc: '',
})

useDismissibleLayer({
  open: () => picker.open,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { picker.open = false },
})
useDismissibleLayer({
  open: () => newLookModal.open,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { newLookModal.open = false },
})

const ep = computed(() => detail.value!.active_episode!)
const directorMemory = computed(() => detail.value?.project.director_memory || null)
const activeJob = computed(() => detail.value?.project.job || null)
const isJobRunning = computed(() => activeJob.value?.status === 'running')
const isHappyWanActive = computed(() => /^happywan/i.test(projModel.value || ''))
const adoptedCount = computed(() => (detail.value?.segments || []).filter(s => Boolean(s.adopted_take_id)).length)
const spokenSegCount = computed(() => (detail.value?.segments || []).filter(s => s.audio_mode === 'native_spoken').length)
const totalLooksCount = computed(() => (detail.value?.characters || []).reduce((s, c) => s + c.look_sheets.length, 0))
const lockedLooksCount = computed(() => (detail.value?.characters || []).reduce((s, c) => s + c.look_sheets.filter(l => Boolean(l.imagePath)).length, 0))

const prevEpisodeLastFrame = computed(() => {
  if (!detail.value?.active_episode) return null
  const curNo = detail.value.active_episode.episode_no
  const prev = [...detail.value.episodes].filter(e => e.episode_no < curNo).sort((a, b) => b.episode_no - a.episode_no)[0]
  return prev?.last_frame_path || null
})

const episodeMissingAssetCount = computed(() => {
  const seen = new Set<string>()
  for (const s of detail.value?.segments || []) {
    for (const mw of s.compiled_inputs?.missingAssets || []) {
      if (mw.role === 'prop') continue
      seen.add(`${mw.role}_${mw.entityId}_${mw.lookId || ''}`)
    }
  }
  return seen.size
})

const activeSeg = computed<RemakeSegmentItem | null>(() => {
  const segs = detail.value?.segments || []
  return segs.find(s => s.id === activeSegId.value) || segs[0] || null
})

const activeSegTakes = computed<RemakeTakeItem[]>(() => {
  if (!activeSeg.value) return []
  return (detail.value?.takes || []).filter(t => t.segment_id === activeSeg.value!.id)
})

function activeTakeForSeg(segId: number): RemakeTakeItem | null {
  return (detail.value?.takes || []).find(
    t => t.segment_id === segId && (t.status === 'queued' || t.status === 'processing'),
  ) || null
}

function isSegRendering(segId: number): boolean {
  return Boolean(activeTakeForSeg(segId))
}

const activeSegActiveTake = computed<RemakeTakeItem | null>(() =>
  activeSeg.value ? activeTakeForSeg(activeSeg.value.id) : null,
)
const activeSegIsRendering = computed(() => Boolean(activeSegActiveTake.value))
const renderingSegCount = computed(() =>
  (detail.value?.segments || []).filter(s => isSegRendering(s.id)).length,
)
const batchPendingSegIds = computed(() =>
  (detail.value?.segments || [])
    .filter(s => !s.adopted_take_id && !isSegRendering(s.id))
    .map(s => s.id),
)

const activeCompiledInputs = computed<CompiledRemakeSlotInput[]>(() => activeSeg.value?.compiled_inputs?.inputs || [])
const activeImageSlots = computed(() => activeCompiledInputs.value.filter(i => i.kind === 'image'))
const activeVideoSlot = computed(() => activeCompiledInputs.value.find(i => i.kind === 'video') || null)
const activeSourcePreviewPath = computed(() => activeVideoSlot.value?.path || activeSeg.value?.source_clip_path || null)
const activeSourceAudioKind = computed<'dubbed' | 'source' | 'silent'>(() => {
  if (activeVideoSlot.value?.role === 'reference_video_dubbed') return 'dubbed'
  if (activeVideoSlot.value?.role === 'reference_video_with_audio') return 'source'
  return 'silent'
})
const ingestPreviewVideoPath = computed(() => {
  if (!ep.value) return null
  if (ingestPreviewMode.value === 'dubbed' && ep.value.dubbed_video_path) {
    return ep.value.dubbed_video_path
  }
  return ep.value.source_video_path
})
const activeAudioSlots = computed(() => activeCompiledInputs.value.filter(i => i.kind === 'audio'))
const activeMissingAssets = computed<RemakeMissingAssetWarning[]>(() => activeSeg.value?.compiled_inputs?.missingAssets || [])

const slotByTagMap = computed(() => {
  const m = new Map<string, CompiledRemakeSlotInput>()
  for (const inp of activeCompiledInputs.value) {
    m.set(inp.tag, inp)
  }
  return m
})

// 将提示词解析为行 + 交互式引用芯片（@图片N / 图N / @视频1 / 视频1 / @音频N / 音频N）
const annotatedPromptLines = computed(() => {
  const raw = (segPromptEdit.value || '').trim()
  if (!raw) return []
  const tagRe = /(@图片\d+|(?<![\u4e00-\u9fa5A-Za-z0-9@])图\d+|@视频1|(?<![\u4e00-\u9fa5A-Za-z0-9@])视频1|@音频\d+|(?<![\u4e00-\u9fa5A-Za-z0-9@])音频\d+)/g
  return raw.split('\n').map((line) => {
    const isHeader = /^【.+】/.test(line.trim())
    const tokens: Array<{ type: 'text' | 'ref'; text: string; slot?: CompiledRemakeSlotInput }> = []
    let last = 0
    let m: RegExpExecArray | null
    while ((m = tagRe.exec(line)) !== null) {
      if (m.index > last) tokens.push({ type: 'text', text: line.slice(last, m.index) })
      const tagText = m[0]
      tokens.push({ type: 'ref', text: tagText, slot: slotByTagMap.value.get(tagText) })
      last = m.index + tagText.length
    }
    if (last < line.length) tokens.push({ type: 'text', text: line.slice(last) })
    return { isHeader, tokens }
  })
})

const castSeriesOptions = computed(() => Array.from(new Set(castAssets.value.map(c => c.series || '通用'))))
const filteredCastAssets = computed(() => {
  const q = picker.search.toLowerCase()
  return castAssets.value.filter(a => {
    if (picker.roleFilter !== 'ALL' && a.role !== picker.roleFilter) return false
    if (picker.seriesFilter !== 'ALL' && (a.series || '通用') !== picker.seriesFilter) return false
    if (q) {
      const hay = `${a.name} ${a.en_name} ${a.variant_label} ${a.outfit} ${a.notes} ${(a.tags || []).join(' ')}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
})

const pickerTitle = computed(() => {
  if (picker.targetKind === 'character_base') return '从资产库选择演员（自动带入默认音色）'
  if (picker.targetKind === 'character_look') return `从资产库导入造型定妆照（${picker.targetLook?.label || ''}）`
  if (picker.targetKind === 'scene_master') return '从资产库选择场景母版'
  return '从资产库选择道具/生物图卡'
})

function fmtTc(sec: number): string {
  const s = Math.max(0, Number(sec) || 0)
  const mm = Math.floor(s / 60)
  const rem = s - mm * 60
  return `${String(mm).padStart(2, '0')}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`
}

function continuityModeLabel(mode?: EpisodeContinuityMode | string | null): string {
  if (mode === 'series_opening') return '第1集开篇建档'
  if (mode === 'seamless_continuation') return '无缝场景衔接'
  if (mode === 'scene_cut_non_contiguous') return '非衔接换场跳切'
  if (mode === 'flashback_or_mixed') return '闪回 / 多线穿插'
  return '跨集连贯'
}

function continuityModeShort(mode?: EpisodeContinuityMode | string | null): string {
  if (mode === 'series_opening') return '开篇建档'
  if (mode === 'seamless_continuation') return '无缝衔接'
  if (mode === 'scene_cut_non_contiguous') return '换场跳切'
  if (mode === 'flashback_or_mixed') return '闪回穿插'
  return ''
}

function epStatusLabel(s: string) {
  const map: Record<string, string> = { draft: '待拉片', analyzed: '已拉片', ready: '资产就绪', rendering: '渲染中', exported: '已导出' }
  return map[s] || s
}

function takeStatusLabel(s: string) {
  const map: Record<string, string> = { queued: '排队', processing: '生成中', completed: '已完成', failed: '失败' }
  return map[s] || s
}

function slotRoleLabel(role: CompiledRemakeSlotInput['role']): string {
  if (role === 'character_look') return '跨集造型'
  if (role === 'character_base') return '基础演员'
  if (role === 'scene_master') return '场景母版'
  if (role === 'prop_master') return '核心道具'
  if (role === 'reference_video_dubbed') return '英文有声底片'
  if (role === 'reference_video_with_audio') return '原声原片'
  if (role === 'reference_video_silent') return '静音原片'
  return '角色样音'
}

function slotRoleClass(role: CompiledRemakeSlotInput['role']): string {
  if (role === 'character_look' || role === 'character_base') return 'role-char'
  if (role === 'scene_master') return 'role-scene'
  if (role === 'prop_master') return 'role-prop'
  if (role === 'reference_video_silent' || role === 'reference_video_with_audio' || role === 'reference_video_dubbed') return 'role-video'
  return 'role-audio'
}

function dlgVisibilityLabel(ln: RemakeDialogueLine): string {
  if (ln.mode === 'os') return 'OS 独白(闭嘴)'
  if (ln.visibility === 'offscreen') return '画外音(闭嘴)'
  if (ln.visibility === 'partial_offscreen') return '半画外(切听者闭嘴)'
  return '正脸开口对嘴'
}

function dialoguePace(ln: RemakeDialogueLine): { text: string; level: 'ok' | 'warn' | 'muted' } {
  if (ln.mode === 'os' || ln.visibility === 'offscreen') return { text: '闭嘴不张口', level: 'muted' }
  const dur = Math.max(0.4, (ln.endSec || 0) - (ln.startSec || 0))
  const words = (ln.isochronicText || ln.targetText || '').trim().split(/\s+/).filter(Boolean).length
  const wps = words / dur
  if (words === 0) return { text: '空台词', level: 'warn' }
  if (wps < 1.3) return { text: `${words}词/${dur.toFixed(1)}s · 偏短`, level: 'warn' }
  if (wps > 4.2) return { text: `${words}词/${dur.toFixed(1)}s · 偏密`, level: 'warn' }
  return { text: `${words}词/${dur.toFixed(1)}s · 适中`, level: 'ok' }
}

function sceneNameById(sid: number | null): string {
  if (!sid) return '未绑场景'
  return detail.value?.scenes.find(s => s.id === sid)?.name || `场景#${sid}`
}

function charNameById(cid: number): string {
  return detail.value?.characters.find(c => c.id === cid)?.name || `#${cid}`
}

function charLooksById(cid: number): RemakeLookAsset[] {
  return detail.value?.characters.find(c => c.id === cid)?.look_sheets || []
}

function fmtSubShotRange(sh: { startSec: number; endSec: number }, seg: RemakeSegmentItem): string {
  const isAbs = seg.start_sec > 0.5 && sh.startSec >= seg.start_sec - 0.15
  const s0 = Math.max(0, isAbs ? sh.startSec - seg.start_sec : sh.startSec)
  const s1 = Math.max(s0, Math.min(seg.duration_sec, isAbs ? sh.endSec - seg.start_sec : sh.endSec))
  return `${s0.toFixed(1)}–${s1.toFixed(1)}s`
}

function segMissingCount(seg: RemakeSegmentItem): number {
  return (seg.compiled_inputs?.missingAssets || []).filter(m => m.role !== 'prop').length
}

function segSlotSummary(seg: RemakeSegmentItem): string {
  const ins = seg.compiled_inputs?.inputs || []
  const imgN = ins.filter(i => i.kind === 'image').length
  const vidN = ins.filter(i => i.kind === 'video').length
  const audN = ins.filter(i => i.kind === 'audio').length
  return `${imgN}图${vidN ? '·1视频' : ''}${audN ? `·${audN}音` : ''}`
}

function openSegmentGalleryLightbox(startIdx: number) {
  const items: LightboxImageItem[] = activeImageSlots.value.map(inp => ({
    src: remakeMediaUrl(inp.path),
    tag: inp.tag,
    roleLabel: slotRoleLabel(inp.role),
    title: inp.label,
    subtitle: inp.entityKey || '',
    meta: inp.subLabel || inp.path,
  }))
  if (activeSeg.value?.contact_sheet_path) {
    items.push({
      src: remakeMediaUrl(activeSeg.value.contact_sheet_path),
      tag: '3×3 拼图',
      roleLabel: '原片分镜拼图',
      title: `第 ${activeSeg.value.segment_index} 段原片 3×3 分镜拼图`,
      subtitle: `${fmtTc(activeSeg.value.start_sec)} – ${fmtTc(activeSeg.value.end_sec)}`,
      meta: activeSeg.value.director_plan?.actionSummary || '',
    })
  }
  if (!items.length) return
  lightbox.items = items
  lightbox.initialIndex = Math.max(0, Math.min(items.length - 1, startIdx))
  lightbox.open = true
}

function openContactSheetLightbox() {
  openSegmentGalleryLightbox(activeImageSlots.value.length)
}

function openLightboxForTag(tag: string) {
  const idx = activeImageSlots.value.findIndex(i => i.tag === tag)
  if (idx >= 0) openSegmentGalleryLightbox(idx)
}

function scrollToSourcePlayer() {
  sourcePlayerCardRef.value?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function syncSegmentEditors(seg: RemakeSegmentItem | null) {
  if (!seg) return
  segPromptEdit.value = seg.prompt_override || seg.compiled_prompt || ''
  segRefModeEdit.value = seg.compiled_inputs?.referenceMode || detail.value?.project.settings?.referenceMode || 'edit'
  segAudioModeEdit.value = seg.audio_mode
  segPrimarySceneIdEdit.value = seg.primary_scene_id
  segSecondarySceneIdEdit.value = seg.secondary_scene_id
  segActiveCharsEdit.value = JSON.parse(JSON.stringify(seg.active_characters || []))
  segActivePropIdsEdit.value = [...(seg.active_prop_ids || [])]
  segDialoguesEdit.value = JSON.parse(JSON.stringify(seg.dialogue_lines || []))
  takesExpanded.value = (detail.value?.takes || []).some(t => t.segment_id === seg.id)
}

async function loadDetail(epId?: number | null) {
  if (!projectId.value) return
  try {
    const res = await remakeAPI.get(projectId.value, epId ?? activeEpisodeId.value)
    detail.value = res
    activeEpisodeId.value = res.active_episode?.id || null
    projDirectorModel.value = res.project.director_model || 'seed-2-2-turbo-261215'
    projModel.value = res.project.video_model
    projRefMode.value = res.project.settings?.referenceMode || 'edit'
    projEditAudioMode.value = res.project.settings?.editAudioMode
      || (res.project.settings?.keepSourceAudioInEdit === true ? 'source' : 'dubbed')
    projResolution.value = res.project.settings?.resolution || '480p'
    projAudioStrategy.value = res.project.audio_strategy
    projConcurrency.value = Math.min(4, Math.max(1, Number(res.project.settings?.concurrency || 4)))
    projGlossary.value = res.project.glossary_text
    if (res.segments.length && !res.segments.some(s => s.id === activeSegId.value)) {
      activeSegId.value = res.segments[0].id
      syncSegmentEditors(res.segments[0])
    } else if (activeSeg.value) {
      syncSegmentEditors(activeSeg.value)
    }
    if (!res.segments.length && activeTab.value === 'segments') {
      activeTab.value = 'ingest'
    }
  } catch (e: any) {
    toast.error(e?.message || '加载复刻项目失败')
  }
}

function selectEpisode(eid: number) {
  activeEpisodeId.value = eid
  activeSegId.value = null
  void loadDetail(eid)
}

function selectSegment(sid: number) {
  activeSegId.value = sid
  syncSegmentEditors((detail.value?.segments || []).find(s => s.id === sid) || null)
}

async function selectDirectorModel(modelId: string) {
  projDirectorModel.value = modelId
  await saveProjectSettings()
}

async function saveProjectSettings() {
  if (!detail.value) return
  try {
    const prev = detail.value.project
    const prevEditAudio = prev.settings?.editAudioMode
      || (prev.settings?.keepSourceAudioInEdit === true ? 'source' : 'dubbed')
    const modeChanged =
      projModel.value !== prev.video_model
      || projAudioStrategy.value !== prev.audio_strategy
      || projRefMode.value !== (prev.settings?.referenceMode || 'edit')
      || projEditAudioMode.value !== prevEditAudio
    const safeConcurrency = Math.min(4, Math.max(1, Math.floor(Number(projConcurrency.value) || 4)))
    projConcurrency.value = safeConcurrency
    await remakeAPI.update(projectId.value, {
      director_model: projDirectorModel.value,
      video_model: projModel.value,
      audio_strategy: projAudioStrategy.value,
      allow_privacy_fallback: false,
      glossary_text: projGlossary.value,
      settings: {
        resolution: projResolution.value,
        referenceMode: projRefMode.value,
        editAudioMode: projEditAudioMode.value,
        keepSourceAudioInEdit: projEditAudioMode.value === 'source',
        concurrency: safeConcurrency,
      },
    })
    const editAudioLabel = projEditAudioMode.value === 'dubbed'
      ? '译制英文有声底片'
      : (projEditAudioMode.value === 'source' ? '原片中文音轨' : '静音 -an 输入')
    toast.success(
      modeChanged
        ? `已同步重编译全剧提示词与切片（${editAudioLabel}）`
        : `项目配置已保存（并发 ${safeConcurrency} 路 · ${projResolution.value}）`,
    )
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '保存配置失败')
  }
}

async function handleUploadEpisode(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file) return
  ;(e.target as HTMLInputElement).value = ''
  try {
    toast.info('正在流式上传视频…')
    const created = await remakeAPI.uploadEpisode(projectId.value, file)
    toast.success(`已上传「${created.title}」`)
    await loadDetail(created.id)
    activeTab.value = 'ingest'
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  }
}

async function handleDeleteEpisode(item: { id: number; title: string }) {
  if (!confirm(`确认删除「${item.title}」？`)) return
  await remakeAPI.deleteEpisode(projectId.value, item.id)
  if (activeEpisodeId.value === item.id) activeEpisodeId.value = null
  await loadDetail()
}

async function handleRunDub() {
  if (!activeEpisodeId.value) return
  try {
    await remakeAPI.runDub(projectId.value, activeEpisodeId.value, false)
    toast.success('已启动 DramaDub 自动配音译制，请等待顶部进度条完成')
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '启动译制失败')
  }
}

async function handleUploadAudio(e: Event, kind: 'dubbed_audio' | 'bgm_audio' | 'srt') {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file || !activeEpisodeId.value) return
  ;(e.target as HTMLInputElement).value = ''
  try {
    await remakeAPI.uploadAudio(projectId.value, activeEpisodeId.value, { [kind]: file })
    toast.success('音频/字幕上传成功')
    await loadDetail(activeEpisodeId.value)
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  }
}

async function handleAnalyze() {
  if (!activeEpisodeId.value) return
  try {
    await remakeAPI.analyzeEpisode(projectId.value, activeEpisodeId.value, {
      sync: false,
      directorModel: projDirectorModel.value,
      forceRetranscribe: forceRetranscribe.value,
    })
    toast.success(`已使用 ${projDirectorModel.value} 启动跨集记忆拉片`)
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '拉片启动失败')
  }
}

async function handleRecompileEpisodePrompts() {
  if (!activeEpisodeId.value) return
  recompiling.value = true
  try {
    await remakeAPI.recompilePrompts(projectId.value, activeEpisodeId.value)
    toast.success('已重编译本集全部提示词与参考图槽位')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '重编译失败')
  } finally {
    recompiling.value = false
  }
}

async function handlePrepareAssets() {
  if (!activeEpisodeId.value) return
  try {
    await remakeAPI.prepareAssets(projectId.value, activeEpisodeId.value, false)
    toast.success('已开始一键备齐缺失资产（未选角自动选角，已有跨集造型/场景自动复用）')
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '启动失败')
  }
}

async function handleAutoCast() {
  if (!detail.value || isJobRunning.value) return
  try {
    await remakeAPI.autoCast(projectId.value, {
      sync: false,
      episode_id: activeEpisodeId.value || undefined,
      generate_looks: true,
      allow_reuse_library: true,
    })
    toast.success('已启动全剧自动选角：优先匹配资产库合适风格演员，无合适则参考图生图生成三视图并入库')
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '启动自动选角失败')
  }
}

async function handleAutoCastCharacter(charId: number, forceRegenerate: boolean) {
  if (!detail.value || isJobRunning.value) return
  busyKey.value = `autocast_${charId}`
  try {
    await remakeAPI.autoCastCharacter(projectId.value, charId, {
      sync: false,
      generate_looks: true,
      allow_reuse_library: !forceRegenerate,
      force_regenerate: forceRegenerate,
    })
    toast.success(
      forceRegenerate
        ? '已启动参考图生图生成角色标准三视图并入库（完成后同步补齐同人脸剧情换装）'
        : '已启动单角色自动选角（库内匹配 / 无合适则生图三视图入库）',
    )
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '单角色自动选角失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleCancelJob() {
  await remakeAPI.cancelJob(projectId.value)
  toast.info('已取消后台任务')
  await loadDetail(activeEpisodeId.value)
}

async function openAssetPicker(
  kind: 'character_base' | 'character_look' | 'scene_master' | 'prop_master',
  targetId: number,
  look?: RemakeLookAsset,
) {
  picker.targetKind = kind
  picker.targetId = targetId
  picker.targetLook = look || null
  picker.search = ''
  picker.roleFilter = kind === 'scene_master' ? '场景' : (kind === 'prop_master' ? '道具' : 'ALL')
  picker.open = true
  if (!castAssets.value.length) {
    try {
      const res = await castAssetsAPI.list()
      castAssets.value = res.items || []
    } catch {}
  }
}

function openPickerForMissingAsset(mw: RemakeMissingAssetWarning) {
  if (mw.role === 'scene') {
    void openAssetPicker('scene_master', mw.entityId)
  } else if (mw.role === 'prop') {
    void openAssetPicker('prop_master', mw.entityId)
  } else if (mw.role === 'character') {
    const ch = detail.value?.characters.find(c => c.id === mw.entityId)
    const lk = ch?.look_sheets.find(l => l.lookId === mw.lookId)
    if (lk) void openAssetPicker('character_look', mw.entityId, lk)
    else void openAssetPicker('character_base', mw.entityId)
  }
}

async function confirmPickAsset(asset: CastAssetItem) {
  try {
    if (picker.targetKind === 'character_base') {
      await remakeAPI.updateCharacter(projectId.value, picker.targetId, { cast_asset_id: asset.id })
      toast.success(`已绑定演员「${asset.name}」${asset.voice_audio_path ? '（已自动继承样音）' : ''}`)
    } else if (picker.targetKind === 'character_look' && picker.targetLook) {
      const assetOutfitText = [asset.appearance, asset.outfit].map(s => String(s || '').trim()).filter(Boolean).join('；')
      await remakeAPI.createOrGenerateLook(projectId.value, picker.targetId, {
        cast_asset_id: asset.id,
        look_id: picker.targetLook.lookId,
        label: picker.targetLook.label,
        outfit_desc: assetOutfitText || '',
        episode_no: activeEpisodeId.value ? ep.value.episode_no : 1,
      })
      toast.success(`已从资产库锁定造型「${picker.targetLook.label}」`)
    } else if (picker.targetKind === 'scene_master') {
      await remakeAPI.generateOrBindSceneMaster(projectId.value, picker.targetId, { cast_asset_id: asset.id })
      toast.success(`已绑定场景母版「${asset.name}」`)
    } else if (picker.targetKind === 'prop_master') {
      await remakeAPI.generateOrBindPropMaster(projectId.value, picker.targetId, { cast_asset_id: asset.id })
      toast.success(`已绑定道具图卡「${asset.name}」`)
    }
    picker.open = false
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '资产绑定失败')
  }
}

async function handleUploadCharVoice(e: Event, charId: number) {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file) return
  ;(e.target as HTMLInputElement).value = ''
  try {
    await remakeAPI.uploadCharacterVoice(projectId.value, charId, file)
    toast.success('角色音色样音已更新')
    await loadDetail(activeEpisodeId.value)
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  }
}

function openNewLookModal(ch: RemakeCharacterItem) {
  newLookModal.charId = ch.id
  newLookModal.charName = ch.name
  newLookModal.lookId = ''
  newLookModal.label = ''
  newLookModal.outfitDesc = ''
  newLookModal.open = true
}

async function submitNewLook() {
  if (!newLookModal.label.trim()) return
  busyKey.value = 'new_look'
  try {
    await remakeAPI.createOrGenerateLook(projectId.value, newLookModal.charId, {
      look_id: newLookModal.lookId || newLookModal.label,
      label: newLookModal.label,
      outfit_desc: newLookModal.outfitDesc || newLookModal.label,
      episode_no: ep.value.episode_no,
    })
    toast.success(`造型「${newLookModal.label}」已生成并跨集锁定`)
    newLookModal.open = false
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '造型生成失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleGenerateLook(charId: number, lk: RemakeLookAsset) {
  busyKey.value = `look_${charId}_${lk.lookId}`
  try {
    await remakeAPI.createOrGenerateLook(projectId.value, charId, {
      look_id: lk.lookId,
      label: lk.label,
      outfit_desc: lk.outfitDesc,
      source_ref_path: lk.sourceRefPath || undefined,
      episode_no: ep.value.episode_no,
    })
    toast.success(`造型「${lk.label}」定妆照已锁定`)
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '生成失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleRemakeLookArkUpload(ch: RemakeCharacterItem, lk: RemakeLookAsset, replaceExisting: boolean) {
  busyKey.value = `ark_${ch.id}_${lk.lookId}`
  try {
    await remakeAPI.arkUploadCharacter(projectId.value, ch.id, {
      look_id: lk.lookId,
      replace_existing: replaceExisting,
    })
    toast.success(`造型「${lk.label}」已上传至火山方舟，等待变为 Active 后 Seedance 自动生效`)
    await loadDetail(activeEpisodeId.value)
    setTimeout(() => {
      void remakeAPI.arkSyncCharacter(projectId.value, ch.id, { look_id: lk.lookId })
        .then(() => loadDetail(activeEpisodeId.value))
        .catch(() => {})
    }, 4000)
  } catch (e: any) {
    toast.error(e?.message || '上传字节素材库失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleRemakeLookArkSync(ch: RemakeCharacterItem, lk: RemakeLookAsset) {
  busyKey.value = `ark_${ch.id}_${lk.lookId}`
  try {
    const res = await remakeAPI.arkSyncCharacter(projectId.value, ch.id, { look_id: lk.lookId })
    const st = res?.ark_asset?.status
    toast.success(st === 'Active' ? `造型「${lk.label}」字节状态已就绪（Active）` : `当前字节状态：${st || '未知'}`)
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '同步字节状态失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleRemakeLookArkDelete(ch: RemakeCharacterItem, lk: RemakeLookAsset) {
  if (!window.confirm(`确定删除火山方舟云端资产 ${lk.ark_asset?.ark_asset_id || ''} 以释放额度吗？（保留本地造型定妆照）`)) return
  busyKey.value = `ark_${ch.id}_${lk.lookId}`
  try {
    await remakeAPI.arkDeleteCharacter(projectId.value, ch.id, lk.lookId)
    toast.success('已删除字节云端资产并释放额度')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '删除字节云端资产失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleGenerateScene(sceneId: number) {
  busyKey.value = `scene_${sceneId}`
  try {
    await remakeAPI.generateOrBindSceneMaster(projectId.value, sceneId)
    toast.success('欧美场景母版已生成并跨集锁定')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '生成失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleQuickAddProp() {
  const name = prompt('请输入核心道具/生物名称（如：大白鲨、白蓝冲浪板、祖传吊坠）')
  if (!name?.trim()) return
  const desc = prompt('请简述外观细节与状态（可选）') || ''
  try {
    await remakeAPI.createProp(projectId.value, { name: name.trim(), description: desc.trim(), first_episode_no: ep.value.episode_no })
    toast.success(`已添加道具「${name.trim()}」`)
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '添加失败')
  }
}

async function handleGenerateProp(propId: number) {
  busyKey.value = `prop_${propId}`
  try {
    await remakeAPI.generateOrBindPropMaster(projectId.value, propId)
    toast.success('道具参考图卡已生成')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '生成失败')
  } finally {
    busyKey.value = ''
  }
}

async function handleDeleteProp(propId: number) {
  if (!confirm('确认删除该道具？')) return
  await remakeAPI.deleteProp(projectId.value, propId)
  await loadDetail(activeEpisodeId.value)
}

function toggleSegProp(propId: number) {
  const idx = segActivePropIdsEdit.value.indexOf(propId)
  if (idx >= 0) segActivePropIdsEdit.value.splice(idx, 1)
  else segActivePropIdsEdit.value.push(propId)
  void saveSegmentConfig()
}

async function copyActivePrompt() {
  try {
    await navigator.clipboard.writeText(segPromptEdit.value || '')
    toast.success('已复制完整提示词')
  } catch {
    toast.error('复制失败，请手动选中复制')
  }
}

async function resetPromptOverride() {
  if (!activeSeg.value) return
  try {
    await remakeAPI.updateSegment(projectId.value, activeSeg.value.id, { prompt_override: '' })
    toast.success('已恢复自动编译提示词')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '恢复失败')
  }
}

async function handleSegmentModeSwitch() {
  if (!activeSeg.value) return
  try {
    await remakeAPI.updateSegment(projectId.value, activeSeg.value.id, {
      audio_mode: segAudioModeEdit.value,
      reference_mode: segRefModeEdit.value,
      prompt_override: '',
    })
    toast.success(
      `已切换为「${segRefModeEdit.value === 'edit' ? '视频编辑' : '纯分镜复刻'} · ${
        segAudioModeEdit.value === 'native_spoken' ? '直接改语与嘴型' : '闭嘴外部配音'
      }」并重编译提示词`,
    )
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '切换模式失败')
  }
}

async function saveSegmentConfig() {
  if (!activeSeg.value) return
  try {
    const isOverridden = segPromptEdit.value.trim() !== (activeSeg.value.compiled_prompt || '').trim()
    await remakeAPI.updateSegment(projectId.value, activeSeg.value.id, {
      audio_mode: segAudioModeEdit.value,
      reference_mode: segRefModeEdit.value,
      primary_scene_id: segPrimarySceneIdEdit.value,
      secondary_scene_id: segSecondarySceneIdEdit.value,
      active_characters: segActiveCharsEdit.value,
      active_prop_ids: segActivePropIdsEdit.value,
      dialogue_lines: segDialoguesEdit.value,
      prompt_override: isOverridden ? segPromptEdit.value : '',
    })
    toast.success('分段配置已保存并重编译')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '保存失败')
  }
}

async function handleStopEpisodeRenders() {
  if (!activeEpisodeId.value || stoppingRenders.value) return
  if (!confirm(`确认立即停止本集全部 ${renderingSegCount.value} 个排队/渲染中的抽卡任务？`)) return
  stoppingRenders.value = true
  try {
    const res = await remakeAPI.stopEpisodeRenders(projectId.value, activeEpisodeId.value)
    toast.success(`已停止 ${res.stoppedCount} 个渲染任务（尚未提交上游的排队任务已直接移出队列）`)
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '停止渲染失败')
  } finally {
    stoppingRenders.value = false
  }
}

async function handleBatchGenerate() {
  if (!activeEpisodeId.value || !detail.value || submittingBatch.value) return
  const pending = batchPendingSegIds.value
  if (!pending.length) {
    if (renderingSegCount.value > 0) {
      toast.info(`当前有 ${renderingSegCount.value} 个分段已在渲染队列中，请勿重复提交`)
    } else {
      toast.info('所有分段均已有采纳版本，如需调整请点击单段重抽')
    }
    return
  }
  submittingBatch.value = true
  try {
    const safeConcurrency = Math.min(4, Math.max(1, Math.floor(Number(projConcurrency.value) || 4)))
    const res = await remakeAPI.generateEpisode(projectId.value, activeEpisodeId.value, {
      segment_ids: pending,
      concurrency: safeConcurrency,
    })
    const queuedCount = res?.queued?.length ?? pending.length
    const skippedCount = res?.skipped_active?.length ?? 0
    const failedList = res?.failed || []
    if (failedList.length > 0) {
      const firstErr = failedList[0]
      const segLabel = firstErr.segmentIndex ? `第 ${firstErr.segmentIndex} 段` : `分段 #${firstErr.segmentId}`
      toast.warning(
        `已并发提交 ${queuedCount} 段入队（并发 ${safeConcurrency} 路${skippedCount ? `，跳过已在队列 ${skippedCount} 段` : ''}）；${failedList.length} 段提交失败（${segLabel}：${firstErr.error}）`,
      )
    } else if (skippedCount > 0) {
      toast.success(`已并发提交 ${queuedCount} 个分段渲染任务（并发 ${safeConcurrency} 路，自动跳过已在队列中的 ${skippedCount} 段）`)
    } else {
      toast.success(`已并发提交 ${queuedCount} 个分段渲染任务（并发 ${safeConcurrency} 路 · ${projModel.value} · ${projResolution.value}）`)
    }
    takesExpanded.value = true
    await loadDetail(activeEpisodeId.value)
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '批量提交失败')
    await loadDetail(activeEpisodeId.value).catch(() => {})
  } finally {
    submittingBatch.value = false
  }
}

async function handleRerollSegment() {
  if (!activeSeg.value || rerollingSeg.value) return
  const existing = activeTakeForSeg(activeSeg.value.id)
  if (existing) {
    toast.info(`第 ${activeSeg.value.segment_index} 段已有任务在渲染队列中（Take #${existing.id}），请等待完成后再提交`)
    return
  }
  rerollingSeg.value = true
  try {
    await remakeAPI.rerollSegment(projectId.value, activeSeg.value.id, {
      reference_mode: segRefModeEdit.value,
      prompt_append: rerollHint.value.trim() || undefined,
    })
    rerollHint.value = ''
    takesExpanded.value = true
    toast.success(`第 ${activeSeg.value.segment_index} 段已提交渲染（${projModel.value} · ${projResolution.value}）`)
    await loadDetail(activeEpisodeId.value)
    startPolling()
  } catch (e: any) {
    toast.error(e?.message || '提交失败')
    await loadDetail(activeEpisodeId.value).catch(() => {})
  } finally {
    rerollingSeg.value = false
  }
}

async function handleAdoptTake(takeId: number) {
  await remakeAPI.adoptTake(takeId)
  toast.success(`已采纳 Take #${takeId}`)
  await loadDetail(activeEpisodeId.value)
}

async function handleSetAudioChoice(takeId: number, choice: 'native' | 'external_dub') {
  await remakeAPI.setTakeAudioChoice(takeId, choice)
  toast.success(choice === 'native' ? '已切换为：保留原生英文对嘴声 + BGM' : '已切换为：使用外部译制音轨')
  await loadDetail(activeEpisodeId.value)
}

async function handleExportEpisode() {
  if (!activeEpisodeId.value) return
  exporting.value = true
  try {
    await remakeAPI.exportEpisode(projectId.value, activeEpisodeId.value, exportBurnSubtitles.value)
    toast.success('整集混合音轨合成导出完成！已自动提取尾帧供下一集衔接')
    await loadDetail(activeEpisodeId.value)
  } catch (e: any) {
    toast.error(e?.message || '导出失败')
  } finally {
    exporting.value = false
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null
function startPolling() {
  if (pollTimer) return
  pollTimer = setInterval(async () => {
    await loadDetail(activeEpisodeId.value)
    const jobRunning = detail.value?.project.job?.status === 'running'
    const takesRunning = (detail.value?.takes || []).some(t => t.status === 'queued' || t.status === 'processing')
    if (!jobRunning && !takesRunning) stopPolling()
  }, 3500)
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

onMounted(async () => {
  await loadDetail()
  if (detail.value?.project.job?.status === 'running' || (detail.value?.takes || []).some(t => t.status === 'queued' || t.status === 'processing')) {
    startPolling()
  }
})
onBeforeUnmount(() => stopPolling())
</script>

<style scoped>
.remake-studio {
  flex: 1;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: var(--bg-canvas, #f6f7fb);
  color: var(--text-primary, #111827);
}
.studio-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 18px;
  background: var(--bg-surface, #fff);
  border-bottom: 1px solid var(--border-subtle, #e5e7eb);
  flex-wrap: wrap;
  flex-shrink: 0;
}
.header-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.btn-icon {
  width: 32px; height: 32px; border-radius: 8px;
  border: 1px solid var(--border-subtle, #e5e7eb); background: transparent;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
}
.proj-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.proj-title { font-size: 16px; font-weight: 700; margin: 0; }
.ep-pill {
  font-size: 12px; padding: 3px 10px; border-radius: 999px;
  background: rgba(99, 102, 241, 0.12); color: #4f46e5; font-weight: 600;
}
.cont-pill {
  font-size: 11px; padding: 3px 9px; border-radius: 999px; font-weight: 600;
}
.cont-pill.series_opening { background: rgba(16, 185, 129, 0.14); color: #047857; }
.cont-pill.seamless_continuation { background: rgba(37, 99, 235, 0.14); color: #1d4ed8; }
.cont-pill.scene_cut_non_contiguous { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.cont-pill.flashback_or_mixed { background: rgba(168, 85, 247, 0.15); color: #7e22ce; }

.header-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ctrl-group {
  display: inline-flex; align-items: center; gap: 5px;
  background: var(--bg-canvas, #f8fafc); border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 8px; padding: 2px 4px 2px 8px;
}
.ctrl-lbl { font-size: 11px; font-weight: 600; color: var(--text-secondary, #64748b); white-space: nowrap; }
.ctrl-group .h-select { border: none; background: transparent; padding: 4px 4px; }
.h-select {
  padding: 5px 10px; border-radius: 8px;
  border: 1px solid var(--border-subtle, #d1d5db); background: var(--bg-surface, #fff);
  font-size: 12px; color: inherit; max-width: 220px;
}
.h-select.compact { padding: 4px 8px; font-size: 12px; max-width: 195px; }
.ctrl-toggle {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 10px; border-radius: 8px;
  border: 1px solid var(--border-subtle, #d1d5db);
  background: var(--bg-canvas, #f8fafc);
  font-size: 12px; font-weight: 600; color: var(--text-secondary, #475569);
  cursor: pointer; user-select: none; white-space: nowrap;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.ctrl-toggle input { margin: 0; accent-color: #4f46e5; cursor: pointer; }
.ctrl-toggle.active {
  border-color: rgba(79, 70, 229, 0.45);
  background: rgba(79, 70, 229, 0.08);
  color: #4338ca;
}
.h-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; cursor: pointer; }

.job-banner {
  display: flex; align-items: center; gap: 14px;
  padding: 8px 18px; background: rgba(79, 70, 229, 0.08);
  border-bottom: 1px solid rgba(79, 70, 229, 0.2); font-size: 12px;
  flex-shrink: 0;
}
.job-info { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
.job-bar { flex: 1; height: 6px; border-radius: 999px; background: rgba(79, 70, 229, 0.16); overflow: hidden; }
.job-fill { height: 100%; background: linear-gradient(90deg, #4f46e5, #8b5cf6); transition: width 0.3s; }

.studio-body { flex: 1; display: flex; min-height: 0; overflow: hidden; }
.ep-rail {
  width: 244px; flex-shrink: 0; min-height: 0; overflow-y: auto;
  background: var(--bg-surface, #fff);
  border-right: 1px solid var(--border-subtle, #e5e7eb);
  padding: 12px; display: flex; flex-direction: column; gap: 12px;
}
.rail-head { display: flex; align-items: center; justify-content: space-between; font-size: 13px; font-weight: 700; flex-shrink: 0; }
.ep-list { display: flex; flex-direction: column; gap: 8px; flex: 1; min-height: 120px; overflow-y: auto; }
.ep-card {
  display: flex; align-items: center; gap: 9px; padding: 7px; border-radius: 10px;
  border: 1px solid var(--border-subtle, #e5e7eb); cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.ep-card.active { border-color: #4f46e5; background: rgba(79, 70, 229, 0.07); }
.ep-thumb {
  position: relative; width: 42px; height: 60px; border-radius: 6px; overflow: hidden;
  background: #111827; flex-shrink: 0; display: flex; align-items: center; justify-content: center;
}
.ep-thumb img { width: 100%; height: 100%; object-fit: cover; }
.ep-no {
  position: absolute; bottom: 2px; left: 2px; font-size: 9px; font-weight: 700;
  padding: 1px 4px; border-radius: 4px; background: rgba(0, 0, 0, 0.72); color: #fff;
}
.ep-meta { flex: 1; min-width: 0; }
.ep-name { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ep-sub { display: flex; gap: 6px; font-size: 11px; color: var(--text-secondary, #6b7280); margin-top: 3px; }
.ep-status { font-weight: 600; }
.ep-status.analyzed, .ep-status.ready { color: #0284c7; }
.ep-status.exported { color: #059669; }
.ep-cont-mini {
  display: inline-block; margin-top: 3px; font-size: 10px; padding: 1px 6px; border-radius: 4px; font-weight: 600;
}
.ep-cont-mini.series_opening { background: rgba(16, 185, 129, 0.12); color: #047857; }
.ep-cont-mini.seamless_continuation { background: rgba(37, 99, 235, 0.12); color: #1d4ed8; }
.ep-cont-mini.scene_cut_non_contiguous { background: rgba(245, 158, 11, 0.15); color: #b45309; }
.ep-cont-mini.flashback_or_mixed { background: rgba(168, 85, 247, 0.13); color: #7e22ce; }

.rail-bible {
  padding: 10px; border-radius: 10px;
  background: var(--bg-canvas, #f8fafc); border: 1px solid var(--border-subtle, #e5e7eb);
}
.rail-bible-title { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 700; margin-bottom: 8px; }
.rail-stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; text-align: center; }
.rail-stats span { display: block; font-size: 10px; color: var(--text-secondary, #6b7280); }
.rail-stats strong { font-size: 13px; color: #4f46e5; }
.rail-mem-row {
  display: flex; justify-content: space-between; align-items: center;
  margin-top: 8px; padding-top: 7px; border-top: 1px dashed var(--border-subtle, #e2e8f0);
  font-size: 11px; color: var(--text-secondary, #475569);
}
.rail-mem-row strong { color: #047857; }
.rail-tip { margin: 7px 0 0; font-size: 11px; color: var(--text-secondary, #6b7280); line-height: 1.45; }

.studio-main {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 18px 48px;
}
.empty-stage {
  text-align: center; padding: 80px 20px; background: var(--bg-surface, #fff);
  border-radius: 14px; border: 1px dashed var(--border-subtle, #d1d5db);
}
.accent-icon { color: #4f46e5; }

.stage-tabs { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
.stage-tab {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 8px 14px; border-radius: 10px;
  border: 1px solid var(--border-subtle, #e5e7eb); background: var(--bg-surface, #fff);
  font-size: 13px; font-weight: 600; cursor: pointer;
}
.stage-tab.active {
  border-color: #4f46e5; background: linear-gradient(135deg, rgba(79, 70, 229, 0.1), rgba(124, 58, 237, 0.1));
  color: #4338ca;
}
.st-num {
  width: 20px; height: 20px; border-radius: 999px; background: rgba(79, 70, 229, 0.14);
  display: inline-flex; align-items: center; justify-content: center; font-size: 11px;
}
.st-badge {
  font-size: 11px; padding: 1px 7px; border-radius: 999px;
  background: rgba(16, 185, 129, 0.14); color: #047857;
}

.stage-panel { display: flex; flex-direction: column; gap: 14px; }
.ingest-grid, .export-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.panel-card {
  background: var(--bg-surface, #fff); border: 1px solid var(--border-subtle, #e5e7eb);
  border-radius: 12px; padding: 16px;
}
.panel-card h3 { margin: 0 0 12px; font-size: 15px; }
.preview-video { width: 100%; max-height: 360px; border-radius: 10px; background: #000; }
.meta-row { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--text-secondary, #6b7280); margin-top: 10px; }
.tone-box {
  margin-top: 10px; padding: 10px 12px; border-radius: 8px;
  background: rgba(99, 102, 241, 0.08); font-size: 12px; line-height: 1.5;
}

/* 跨集衔接视觉对照卡 */
.cont-card {
  margin-top: 12px; padding: 12px; border-radius: 10px;
  background: var(--bg-canvas, #f8fafc); border: 1px solid var(--border-subtle, #e2e8f0);
}
.cont-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
.reused-ep-tag {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: rgba(16, 185, 129, 0.12); color: #047857; font-weight: 600;
}
.cont-reason { margin: 0 0 6px; font-size: 12px; line-height: 1.55; color: #1e293b; }
.cont-summary { margin: 4px 0; font-size: 12px; line-height: 1.5; color: var(--text-secondary, #475569); }
.cont-frames { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 10px; }
.cont-frame {
  position: relative; aspect-ratio: 9 / 12; border-radius: 8px; overflow: hidden; background: #0f172a;
}
.cont-frame img { width: 100%; height: 100%; object-fit: cover; }
.cont-frame em {
  position: absolute; bottom: 0; left: 0; right: 0; text-align: center; font-style: normal;
  font-size: 10px; background: rgba(15, 23, 42, 0.78); color: #fff; padding: 2px 0;
}

/* 全模态导演选择器 */
.director-picker-box { margin-bottom: 12px; }
.dir-model-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 6px; }
.dir-model-card {
  text-align: left; padding: 9px 10px; border-radius: 10px;
  border: 1px solid var(--border-subtle, #e2e8f0); background: var(--bg-canvas, #f8fafc);
  cursor: pointer; transition: border-color 0.15s, background 0.15s;
}
.dir-model-card.active {
  border-color: #4f46e5; background: rgba(79, 70, 229, 0.08);
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.12);
}
.dm-top { display: flex; flex-direction: column; gap: 2px; margin-bottom: 4px; }
.dm-top strong { font-size: 12px; color: #111827; }
.dm-top code { font-size: 10px; color: #4f46e5; }
.dir-model-card p { margin: 0; font-size: 11px; color: var(--text-secondary, #64748b); line-height: 1.4; }

.audio-status { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; font-size: 13px; }
.a-row { display: flex; justify-content: space-between; }
.a-row strong.ok { color: #059669; }
.action-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.upload-audio-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.mini-upload {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  padding: 9px 8px; border-radius: 8px; border: 1px dashed var(--border-subtle, #cbd5e1);
  font-size: 11px; text-align: center; cursor: pointer; background: var(--bg-canvas, #f8fafc);
}
.mini-upload input { display: none; }
.analyze-cta { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border-subtle, #e5e7eb); }
.cta-note { margin: 8px 0 0; font-size: 12px; color: var(--text-secondary, #6b7280); line-height: 1.5; }

/* ─── 导演跨集记忆面板 (Tab 2) ─── */
.memory-panel {
  background: linear-gradient(180deg, rgba(79, 70, 229, 0.05), var(--bg-surface, #fff) 80px);
  border: 1px solid rgba(79, 70, 229, 0.22); border-radius: 14px; padding: 16px;
}
.memory-head {
  display: flex; justify-content: space-between; align-items: flex-start;
  gap: 14px; flex-wrap: wrap; margin-bottom: 12px;
}
.memory-head h3 { margin: 0 0 4px; font-size: 15px; display: flex; align-items: center; gap: 7px; color: #312e81; }
.inline-icon { color: #4f46e5; }
.mem-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.mem-tab {
  padding: 5px 11px; border-radius: 8px; font-size: 12px; font-weight: 600;
  border: 1px solid var(--border-subtle, #e2e8f0); background: #fff; cursor: pointer; color: #475569;
}
.mem-tab.active { border-color: #4f46e5; background: #4f46e5; color: #fff; }
.mem-premise-row { display: grid; grid-template-columns: 1.3fr 1fr; gap: 10px; margin-bottom: 12px; }
.mem-premise-card {
  padding: 10px 12px; border-radius: 10px; background: #fff; border: 1px solid var(--border-subtle, #e2e8f0);
}
.mem-premise-card p { margin: 4px 0 0; font-size: 12px; line-height: 1.55; color: #1e293b; }
.mem-timeline { display: flex; flex-direction: column; gap: 10px; }
.mem-ep-card {
  padding: 12px 14px; border-radius: 10px; background: #fff;
  border: 1px solid var(--border-subtle, #e2e8f0); border-left: 4px solid #6366f1;
}
.mem-ep-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.mem-ep-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ep-num-badge { font-size: 12px; padding: 2px 8px; border-radius: 6px; background: #1e1b4b; color: #fff; }
.mem-ep-title { font-size: 13px; font-weight: 700; }
.dir-tag { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: #f1f5f9; color: #475569; }
.mem-line { margin: 4px 0; font-size: 12px; line-height: 1.55; color: #334155; }
.mem-state-pair {
  display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px;
  padding: 8px 10px; border-radius: 8px; background: #f8fafc; font-size: 11px; color: #475569;
}
.mem-state-pair span { font-weight: 700; color: #1e293b; }
.mem-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }
.mem-card { padding: 12px; border-radius: 10px; background: #fff; border: 1px solid var(--border-subtle, #e2e8f0); }
.mem-looks { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
.mem-latest { margin: 8px 0 0; font-size: 11px; color: #4338ca; font-weight: 600; }
.prop-hist { display: flex; flex-direction: column; gap: 5px; margin-top: 6px; }
.prop-hist-row { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #475569; }

/* 公共可点击放大图片包裹 */
.zoomable-box { position: relative; cursor: zoom-in; }
.zoom-icon {
  position: absolute; top: 6px; right: 6px;
  width: 24px; height: 24px; border-radius: 999px;
  background: rgba(15, 23, 42, 0.74); color: #fff;
  display: flex; align-items: center; justify-content: center;
  opacity: 0; transition: opacity 0.15s, transform 0.15s;
  pointer-events: none;
}
.zoomable-box:hover .zoom-icon, .zoom-icon.always { opacity: 1; }
.zoomable-box:hover .zoom-icon { transform: scale(1.08); background: rgba(79, 70, 229, 0.9); }

/* 跨集资产圣经卡片 (Tab 2) */
.bible-toolbar {
  display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap;
  padding: 14px 16px; border-radius: 12px; background: var(--bg-surface, #fff);
  border: 1px solid var(--border-subtle, #e5e7eb);
}
.bible-toolbar h3 { margin: 0 0 4px; font-size: 15px; }
.bible-toolbar-btns { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex-shrink: 0; }
.bible-section {
  background: var(--bg-surface, #fff); border: 1px solid var(--border-subtle, #e5e7eb);
  border-radius: 12px; padding: 16px;
}
.sec-title { margin: 0 0 12px; font-size: 14px; font-weight: 700; }
.sec-head-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.sec-head-row .sec-title { margin: 0; }

.char-cards { display: flex; flex-direction: column; gap: 14px; }
.char-card { border: 1px solid var(--border-subtle, #e5e7eb); border-radius: 12px; padding: 14px; background: var(--bg-canvas, #fafbff); }
.char-top { display: flex; gap: 16px; flex-wrap: wrap; align-items: flex-start; }
.char-avatar-pair { display: flex; align-items: center; gap: 8px; }
.av-box {
  position: relative; width: 76px; height: 96px; border-radius: 8px; overflow: hidden;
  background: #1e293b; color: #94a3b8; display: flex; align-items: center; justify-content: center; font-size: 11px;
}
.av-box.target { border: 2px solid rgba(79, 70, 229, 0.4); }
.av-box img { width: 100%; height: 100%; object-fit: cover; }
.av-box em {
  position: absolute; bottom: 0; left: 0; right: 0; text-align: center;
  font-style: normal; font-size: 10px; background: rgba(0, 0, 0, 0.65); color: #fff; padding: 1px 0;
}
.char-info { flex: 1; min-width: 240px; }
.char-name-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.char-name-row code { font-size: 11px; padding: 1px 6px; border-radius: 5px; background: rgba(79, 70, 229, 0.1); color: #4338ca; }
.ep-tag { font-size: 10px; padding: 2px 6px; border-radius: 999px; background: rgba(15, 23, 42, 0.08); color: #334155; }
.loc-txt { margin: 6px 0; font-size: 12px; color: var(--text-secondary, #4b5563); }
.char-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.mini-audio { width: 100%; max-width: 300px; height: 28px; }

.looks-box { margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border-subtle, #d1d5db); }
.looks-head { display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 600; margin-bottom: 8px; }
.looks-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 10px; }
.look-item { background: var(--bg-surface, #fff); border: 1px solid var(--border-subtle, #e5e7eb); border-radius: 10px; padding: 8px; }
.look-img-wrap {
  position: relative; aspect-ratio: 3 / 4; border-radius: 8px; overflow: hidden; background: #0f172a; margin-bottom: 6px;
}
.look-img-wrap img { width: 100%; height: 100%; object-fit: cover; }
.dim-img { opacity: 0.62; }
.look-placeholder {
  width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;
  font-size: 11px; color: #94a3b8;
}
.look-status {
  position: absolute; top: 6px; left: 6px; font-size: 10px; font-weight: 600;
  padding: 2px 7px; border-radius: 999px; background: rgba(245, 158, 11, 0.9); color: #fff;
}
.look-status.locked { background: rgba(16, 185, 129, 0.92); }
.look-ark-badge {
  position: absolute; bottom: 6px; left: 6px; font-size: 10px; font-weight: 600;
  padding: 2px 7px; border-radius: 999px; color: #fff;
}
.look-ark-badge.is-active { background: rgba(5, 150, 105, 0.94); }
.look-ark-badge.is-processing { background: rgba(217, 119, 6, 0.94); }
.look-ark-badge.is-failed { background: rgba(220, 38, 38, 0.94); }
.look-ark-del-btn { color: #dc2626; }
.look-meta { display: flex; flex-direction: column; gap: 2px; font-size: 11px; margin-bottom: 6px; }
.look-meta code { font-size: 10px; color: #6366f1; }
.look-outfit {
  font-size: 10.5px; color: var(--text-secondary, #475569);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  line-height: 1.35;
}
.used-eps { font-size: 10px; color: var(--text-secondary, #6b7280); }
.look-btns { display: flex; gap: 5px; flex-wrap: wrap; }

.scene-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
.scene-card { border: 1px solid var(--border-subtle, #e5e7eb); border-radius: 10px; padding: 10px; background: var(--bg-canvas, #fafbff); }
.scene-imgs { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; }
.sc-img { position: relative; aspect-ratio: 9 / 12; border-radius: 8px; overflow: hidden; background: #0f172a; }
.sc-img img { width: 100%; height: 100%; object-fit: cover; }
.sc-img em {
  position: absolute; bottom: 0; left: 0; right: 0; text-align: center; font-style: normal;
  font-size: 10px; background: rgba(0, 0, 0, 0.65); color: #fff; padding: 2px 0;
}
.scene-sub { font-size: 11px; color: var(--text-secondary, #6b7280); margin: 4px 0 8px; display: flex; gap: 6px; }

.prop-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; }
.prop-card {
  display: flex; gap: 10px; padding: 10px; border-radius: 10px;
  border: 1px solid var(--border-subtle, #e5e7eb); background: var(--bg-canvas, #fafbff);
}
.prop-img { width: 70px; height: 70px; border-radius: 8px; overflow: hidden; background: #0f172a; flex-shrink: 0; }
.prop-img img { width: 100%; height: 100%; object-fit: cover; }
.prop-body { flex: 1; min-width: 0; }

/* ─── ★ Tab 3: 成熟产品级分段视频编辑工作台 ★ ─── */
.seg-toolbar {
  display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;
  padding: 10px 14px; border-radius: 12px; background: var(--bg-surface, #fff);
  border: 1px solid var(--border-subtle, #e5e7eb); font-size: 12px;
}
.seg-summary { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sep { color: #cbd5e1; }
.pill-mini { font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
.pill-mini.spoken { background: rgba(16, 185, 129, 0.14); color: #047857; }
.pill-mini.os { background: rgba(100, 116, 139, 0.14); color: #475569; }
.warn-pill {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px;
  background: rgba(245, 158, 11, 0.16); color: #b45309;
}
.toolbar-btns { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.seg-split { display: flex; gap: 14px; align-items: flex-start; min-height: 0; }
.seg-rail {
  width: 286px; flex-shrink: 0; display: flex; flex-direction: column; gap: 8px;
  position: sticky; top: 0;
  max-height: calc(100vh - 190px); overflow-y: auto; padding-right: 2px;
}
.seg-film-card {
  display: flex; gap: 10px; padding: 8px; border-radius: 11px;
  background: var(--bg-surface, #fff); border: 1.5px solid var(--border-subtle, #e5e7eb);
  cursor: pointer; transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.seg-film-card:hover { border-color: #a5b4fc; }
.seg-film-card.active {
  border-color: #4f46e5; background: rgba(79, 70, 229, 0.05);
  box-shadow: 0 4px 14px rgba(79, 70, 229, 0.1);
}
.seg-film-thumb {
  position: relative; width: 72px; height: 72px; border-radius: 8px; overflow: hidden;
  background: #0f172a; flex-shrink: 0;
}
.seg-film-thumb img { width: 100%; height: 100%; object-fit: cover; }
.seg-thumb-empty { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; color: #94a3b8; font-size: 12px; }
.seg-idx-badge {
  position: absolute; top: 3px; left: 3px; font-size: 10px; font-weight: 700;
  padding: 1px 5px; border-radius: 4px; background: rgba(15, 23, 42, 0.82); color: #fff;
}
.seg-dur-badge {
  position: absolute; bottom: 3px; right: 3px; font-size: 9px; font-weight: 600;
  padding: 1px 4px; border-radius: 4px; background: rgba(79, 70, 229, 0.88); color: #fff;
}
.seg-film-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; justify-content: center; }
.seg-tc-row { display: flex; justify-content: space-between; align-items: center; gap: 4px; }
.seg-time { font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #334155; font-weight: 600; }
.seg-warn-dot {
  width: 16px; height: 16px; border-radius: 999px; background: #f59e0b; color: #fff;
  font-size: 10px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center;
}
.rendering-pill {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 1px 6px; border-radius: 999px;
  background: rgba(79, 70, 229, 0.14); color: #4f46e5;
  font-size: 10px; font-weight: 700; white-space: nowrap;
}
.ok-dot { color: #059669; font-weight: 700; font-size: 12px; }
.seg-scene-row { display: flex; gap: 4px; flex-wrap: wrap; }
.scene-chip {
  font-size: 10px; padding: 1px 6px; border-radius: 4px;
  background: rgba(14, 165, 233, 0.12); color: #0369a1; font-weight: 600;
  max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.scene-chip.sec { background: rgba(168, 85, 247, 0.12); color: #7e22ce; }
.seg-item-badges { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.mode-tag { font-size: 10px; padding: 1px 6px; border-radius: 999px; font-weight: 600; }
.mode-tag.native_spoken { background: rgba(16, 185, 129, 0.14); color: #047857; }
.mode-tag.external_dub_os { background: rgba(100, 116, 139, 0.14); color: #475569; }
.mode-tag.unmanned { background: rgba(245, 158, 11, 0.14); color: #b45309; }
.slot-stat { font-size: 10px; color: #64748b; }

.seg-detail {
  flex: 1; min-width: 0; background: var(--bg-surface, #fff);
  border: 1px solid var(--border-subtle, #e5e7eb); border-radius: 14px; padding: 16px;
}
.seg-detail-head {
  display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap;
  padding-bottom: 12px; border-bottom: 1px solid var(--border-subtle, #e5e7eb); margin-bottom: 14px;
}
.seg-head-left { flex: 1; min-width: 260px; }
.seg-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seg-title-row h3 { margin: 0; font-size: 16px; font-weight: 700; }
.tc-pill {
  font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 2px 9px; border-radius: 6px; background: #f1f5f9; color: #334155; font-weight: 600;
}
.model-mini { font-size: 11px; color: #6366f1; background: rgba(99, 102, 241, 0.1); padding: 2px 7px; border-radius: 6px; }
.transition-note {
  display: inline-flex; align-items: center; gap: 5px; margin: 6px 0 0;
  font-size: 12px; color: #0369a1; background: rgba(14, 165, 233, 0.08);
  padding: 3px 9px; border-radius: 6px;
}
.subshot-strip { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; margin-top: 8px; }
.subshot-lbl { font-size: 11px; color: #64748b; font-weight: 600; }
.subshot-chip {
  font-size: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 2px 6px; border-radius: 5px; background: #f8fafc; border: 1px solid #e2e8f0; color: #475569;
}
.seg-head-btns { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

/* ★ 参考素材 1:1 槽位对照栏 ★ */
.slot-board {
  background: linear-gradient(180deg, #f8faff, #ffffff);
  border: 1.5px solid rgba(99, 102, 241, 0.25);
  border-radius: 12px; padding: 13px 14px; margin-bottom: 14px;
}
.slot-board-head {
  display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px;
}
.slot-board-title { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 13px; }
.slot-board-sub { font-size: 11px; color: #64748b; }
.slot-board-sub code { color: #4f46e5; font-weight: 600; }
.slot-count-pill {
  font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 999px;
  background: rgba(79, 70, 229, 0.1); color: #4338ca;
}
.slot-cards-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(154px, 1fr)); gap: 10px;
}
.slot-card {
  display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 10px;
  background: #fff; border: 1.5px solid #e2e8f0;
  transition: border-color 0.15s, box-shadow 0.15s, transform 0.15s;
}
.slot-card.highlighted {
  border-color: #4f46e5 !important;
  box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.2);
  transform: translateY(-2px);
}
.slot-card-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; }
.slot-tag-badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px; font-weight: 800; padding: 2px 7px; border-radius: 6px;
  background: linear-gradient(135deg, #4f46e5, #7c3aed); color: #fff;
}
.slot-tag-badge.vid { background: linear-gradient(135deg, #0284c7, #0ea5e9); }
.slot-tag-badge.aud { background: linear-gradient(135deg, #059669, #10b981); }
.slot-role-pill { font-size: 10px; padding: 1px 6px; border-radius: 999px; font-weight: 600; }
.slot-role-pill.role-char { background: rgba(99, 102, 241, 0.12); color: #4338ca; }
.slot-role-pill.role-scene { background: rgba(14, 165, 233, 0.14); color: #0369a1; }
.slot-role-pill.role-prop { background: rgba(245, 158, 11, 0.15); color: #b45309; }
.slot-role-pill.role-video { background: rgba(2, 132, 199, 0.12); color: #0369a1; }
.slot-role-pill.role-audio { background: rgba(16, 185, 129, 0.14); color: #047857; }

.slot-thumb {
  position: relative; aspect-ratio: 4 / 3; border-radius: 8px; overflow: hidden; background: #f1f5f9;
  display: flex; align-items: center; justify-content: center;
}
.slot-thumb img { width: 100%; height: 100%; object-fit: contain; }
.video-slot-preview { cursor: pointer; background: #0f172a; }
.video-slot-preview img { object-fit: cover; }
.play-badge {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  background: rgba(15, 23, 42, 0.45); color: #fff;
}
.slot-audio-box {
  height: 76px; border-radius: 8px; background: #f0fdf4; border: 1px solid #bbf7d0;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 6px;
}
.slot-audio-player { width: 100%; height: 28px; }
.slot-card-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.slot-card-info strong {
  font-size: 12px; color: #0f172a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.slot-sub { font-size: 10px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.slot-key { font-size: 10px; color: #6366f1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.missing-strip {
  margin-top: 10px; padding: 9px 11px; border-radius: 9px;
  background: rgba(245, 158, 11, 0.09); border: 1px solid rgba(245, 158, 11, 0.35);
}
.missing-head { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 700; color: #b45309; margin-bottom: 6px; }
.missing-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.missing-chip {
  display: inline-flex; align-items: center; gap: 8px; font-size: 11px; color: #78350f;
  background: #fff; border: 1px solid rgba(245, 158, 11, 0.35); padding: 4px 8px; border-radius: 8px;
}

/* 原片画音 + 导演解读 */
.seg-evidence-grid { display: grid; grid-template-columns: 360px 1fr; gap: 12px; }
.seg-box {
  padding: 12px; border-radius: 11px; background: var(--bg-canvas, #f8fafc);
  border: 1px solid var(--border-subtle, #e2e8f0);
}
.box-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.box-lbl { font-size: 12px; font-weight: 700; color: #334155; }
.media-pair { display: flex; flex-direction: column; gap: 10px; }
.player-wrap, .sheet-wrap { display: flex; flex-direction: column; gap: 4px; }
.seg-video-compact { width: 100%; max-height: 260px; border-radius: 8px; background: #000; }
.sheet-wrap { border-radius: 8px; overflow: hidden; background: #0f172a; }
.sheet-img { width: 100%; display: block; object-fit: contain; max-height: 230px; }
.media-cap { font-size: 11px; color: #64748b; text-align: center; }

.quick-bind-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px; }
.qb-item { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: #475569; font-weight: 600; }
.qb-item .h-select { max-width: 100%; }
.qb-sub-lbl { display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 6px; }
.qb-chars { margin-bottom: 10px; }
.bind-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; font-size: 12px; }
.char-lbl { min-width: 66px; }
.prop-toggle-list { display: flex; flex-wrap: wrap; gap: 6px; }
.prop-chip-btn {
  display: inline-flex; align-items: center; gap: 4px; font-size: 11px;
  padding: 3px 9px; border-radius: 999px; border: 1px solid #cbd5e1;
  background: #fff; color: #475569; cursor: pointer;
}
.prop-chip-btn.active { border-color: #4f46e5; background: rgba(79, 70, 229, 0.12); color: #3730a3; font-weight: 600; }
.no-img-dot { font-style: normal; color: #f59e0b; font-size: 10px; }

.beats-panel { border-top: 1px dashed #cbd5e1; padding-top: 6px; }
.dir-summary { margin: 0 0 6px; font-size: 12px; line-height: 1.5; color: #1e293b; }
.beat-list { margin: 0 0 8px; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; line-height: 1.5; color: #334155; }
.dir-tags-row { display: flex; flex-wrap: wrap; gap: 8px; font-size: 11px; color: #475569; }
.dir-kv { background: #fff; border: 1px solid #e2e8f0; padding: 3px 7px; border-radius: 6px; }

/* 对白工作表 */
.dlg-table-wrap { overflow-x: auto; }
.dlg-table { width: 100%; border-collapse: collapse; font-size: 12px; background: #fff; border-radius: 8px; overflow: hidden; }
.dlg-table th {
  text-align: left; padding: 7px 9px; font-size: 11px; color: #64748b;
  background: #f1f5f9; border-bottom: 1px solid #e2e8f0;
}
.dlg-table td { padding: 7px 9px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
.mono-cell { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #475569; white-space: nowrap; }
.spk-cell { display: flex; flex-direction: column; gap: 3px; }
.src-cell { font-size: 12px; color: #334155; line-height: 1.4; }
.emo-note { display: block; font-size: 10px; color: #64748b; margin-top: 2px; }
.dlg-tag { display: inline-block; width: fit-content; font-size: 10px; padding: 1px 6px; border-radius: 5px; font-weight: 600; }
.dlg-tag.spoken { background: rgba(16, 185, 129, 0.14); color: #047857; }
.dlg-tag.partial { background: rgba(59, 130, 246, 0.14); color: #1d4ed8; }
.dlg-tag.os { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.pace-pill { display: inline-block; font-size: 10px; padding: 2px 7px; border-radius: 999px; font-weight: 600; white-space: nowrap; }
.pace-pill.ok { background: rgba(16, 185, 129, 0.14); color: #047857; }
.pace-pill.warn { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.pace-pill.muted { background: #e2e8f0; color: #64748b; }

/* ★ 交互式提示词工作台 ★ */
.prompt-workbench { background: #fff; border: 1.5px solid #e2e8f0; }
.pw-head-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.pw-mode-switch {
  display: inline-flex; background: #f1f5f9; padding: 2px; border-radius: 8px;
}
.pw-tab {
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border-radius: 6px;
  border: none; background: transparent; font-size: 11px; font-weight: 600; color: #64748b; cursor: pointer;
}
.pw-tab.active { background: #fff; color: #4338ca; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08); }
.override-pill { font-size: 10px; padding: 2px 7px; border-radius: 999px; background: rgba(245, 158, 11, 0.15); color: #b45309; font-weight: 600; }
.pw-head-btns { display: flex; align-items: center; gap: 6px; }
.char-cnt { font-size: 11px; color: #94a3b8; font-variant-numeric: tabular-nums; }

.annotated-prompt {
  background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px;
  padding: 12px 14px; font-size: 12.5px; line-height: 1.85; color: #1e293b;
  max-height: 440px; overflow-y: auto;
}
.ap-line { margin-bottom: 4px; word-break: break-word; }
.ap-line.ap-section {
  margin-top: 10px; font-weight: 700; color: #312e81;
  padding-top: 6px; border-top: 1px dashed #e2e8f0;
}
.ap-line.ap-section:first-child { margin-top: 0; border-top: none; padding-top: 0; }

.ref-chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 7px 1px 3px; margin: 0 2px; border-radius: 7px;
  font-size: 11.5px; font-weight: 600; vertical-align: middle;
  border: 1px solid transparent; cursor: pointer; line-height: 1.35;
  transition: transform 0.12s, box-shadow 0.12s;
}
.ref-chip:hover, .ref-chip.highlighted {
  transform: translateY(-1px);
  box-shadow: 0 0 0 2.5px rgba(79, 70, 229, 0.25);
}
.img-chip.role-char { background: #eef2ff; border-color: #c7d2fe; color: #3730a3; }
.img-chip.role-scene { background: #e0f2fe; border-color: #bae6fd; color: #0369a1; }
.img-chip.role-prop { background: #fef3c7; border-color: #fde68a; color: #92400e; }
.vid-chip { background: #e0f2fe; border-color: #7dd3fc; color: #0369a1; padding-left: 6px; }
.aud-chip { background: #d1fae5; border-color: #6ee7b7; color: #047857; padding-left: 6px; cursor: default; }
.unknown-chip { background: #f1f5f9; border-color: #cbd5e1; color: #64748b; padding-left: 6px; }
.chip-thumb { width: 18px; height: 18px; border-radius: 4px; object-fit: cover; flex-shrink: 0; }
.chip-tag { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 800; }
.chip-name { max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; opacity: 0.9; }

.reroll-bar { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
.reroll-bar .f-input { flex: 1; min-width: 220px; }

/* 折叠式 Takes 抽屉 */
.takes-drawer {
  margin-top: 14px; border: 1px solid #e2e8f0; border-radius: 11px; overflow: hidden; background: #fff;
}
.drawer-toggle {
  width: 100%; display: flex; align-items: center; justify-content: space-between;
  padding: 10px 14px; background: #f8fafc; border: none; cursor: pointer; text-align: left;
}
.drawer-left { display: flex; align-items: center; gap: 8px; font-size: 13px; flex-wrap: wrap; }
.drawer-left .rotated { transform: rotate(-90deg); }
.takes-body { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.take-card { border: 1px solid var(--border-subtle, #e5e7eb); border-radius: 10px; padding: 12px; background: var(--bg-canvas, #fafbff); }
.take-card.adopted { border-color: #10b981; background: rgba(16, 185, 129, 0.04); }
.take-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
.take-badges, .take-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.tk-tag { font-size: 10px; padding: 2px 7px; border-radius: 999px; font-weight: 600; }
.tk-tag.completed { background: rgba(16, 185, 129, 0.15); color: #047857; }
.tk-tag.processing, .tk-tag.queued { background: rgba(59, 130, 246, 0.15); color: #1d4ed8; }
.tk-tag.failed { background: rgba(239, 68, 68, 0.15); color: #b91c1c; }
.model-chip { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: rgba(15, 23, 42, 0.08); font-family: ui-monospace, monospace; }
.adopted-chip { font-size: 10px; padding: 2px 7px; border-radius: 999px; background: #10b981; color: #fff; font-weight: 600; }
.err-note { font-size: 12px; margin: 4px 0; color: #b91c1c; }
.take-body { display: grid; grid-template-columns: 240px 1fr; gap: 12px; margin-top: 8px; }
.take-video { width: 100%; max-height: 300px; border-radius: 8px; background: #000; }
.qa-col { display: flex; flex-direction: column; gap: 8px; }
.qa-box { padding: 10px; border-radius: 8px; background: var(--bg-surface, #fff); border: 1px solid var(--border-subtle, #e5e7eb); font-size: 12px; }
.qa-box.qa-pass { border-color: rgba(16, 185, 129, 0.45); background: rgba(16, 185, 129, 0.05); }
.qa-box.qa-warn { border-color: rgba(245, 158, 11, 0.55); background: rgba(245, 158, 11, 0.06); }
.qa-title { font-weight: 700; margin-bottom: 5px; }
.qa-line, .qa-sum { margin: 3px 0; line-height: 1.45; }
.choice-row { display: flex; gap: 6px; flex-wrap: wrap; }
.choice-btn {
  padding: 5px 10px; border-radius: 7px; border: 1px solid var(--border-subtle, #d1d5db);
  background: var(--bg-surface, #fff); font-size: 11px; cursor: pointer;
}
.choice-btn.active { border-color: #4f46e5; background: rgba(79, 70, 229, 0.12); color: #3730a3; font-weight: 600; }

/* 表单与按钮 */
.f-item { display: flex; flex-direction: column; gap: 5px; font-size: 12px; font-weight: 500; }
.f-input, .f-textarea {
  padding: 7px 10px; border-radius: 8px; border: 1px solid var(--border-subtle, #d1d5db);
  background: var(--bg-surface, #fff); font-size: 12px; color: inherit; width: 100%; box-sizing: border-box;
}
.f-textarea.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; line-height: 1.55; }
.muted-text { font-size: 12px; color: var(--text-secondary, #6b7280); margin: 0; }
.mini-empty {
  padding: 24px; text-align: center; font-size: 12px; color: var(--text-secondary, #6b7280);
  border-radius: 10px; background: var(--bg-canvas, #f8fafc); border: 1px dashed var(--border-subtle, #cbd5e1);
}
.mini-empty.compact { padding: 14px; }
.b-chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(79, 70, 229, 0.1); color: #4338ca; }

.btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 8px;
  font-size: 12px; font-weight: 600; cursor: pointer; border: 1px solid transparent; text-decoration: none;
}
.btn-lg { padding: 10px 16px; font-size: 13px; }
.btn-sm { padding: 5px 10px; font-size: 12px; }
.btn-xs { padding: 4px 8px; font-size: 11px; }
.btn-primary { background: #4f46e5; color: #fff; }
.btn-accent { background: linear-gradient(135deg, #4f46e5, #7c3aed); color: #fff; }
.btn-ghost { background: transparent; border-color: var(--border-subtle, #d1d5db); color: inherit; }
.btn-danger-ghost {
  background: rgba(239, 68, 68, 0.08);
  border-color: rgba(239, 68, 68, 0.4);
  color: #dc2626;
}
.btn-danger-ghost:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.15);
  border-color: #dc2626;
}
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.upload-lbl { cursor: pointer; }
.icon-del {
  background: transparent; border: none; color: #9ca3af; cursor: pointer; padding: 4px; border-radius: 6px;
}
.icon-del:hover { color: #ef4444; background: rgba(239, 68, 68, 0.1); }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

/* 弹窗 */
.modal-mask {
  position: fixed; inset: 0; background: rgba(15, 23, 42, 0.55);
  display: flex; align-items: center; justify-content: center; z-index: 200; padding: 16px;
}
.picker-modal {
  width: 820px; max-width: 96vw; max-height: 86vh; display: flex; flex-direction: column;
  background: var(--bg-surface, #fff); border-radius: 14px; padding: 18px;
}
.picker-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.picker-head h3 { margin: 0; font-size: 15px; }
.picker-filters { display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.picker-filters .f-input { flex: 1; min-width: 180px; }
.picker-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px; overflow-y: auto; padding-right: 4px;
}
.picker-card {
  border: 1px solid var(--border-subtle, #e5e7eb); border-radius: 10px; overflow: hidden;
  cursor: pointer; background: var(--bg-canvas, #fafbff); transition: border-color 0.15s, transform 0.15s;
}
.picker-card:hover { border-color: #4f46e5; transform: translateY(-2px); }
.picker-img-wrap { position: relative; }
.picker-img { width: 100%; aspect-ratio: 3 / 4; object-fit: cover; display: block; background: #0f172a; }
.picker-zoom-btn {
  position: absolute; top: 6px; right: 6px; width: 26px; height: 26px; border-radius: 999px;
  border: none; background: rgba(15, 23, 42, 0.78); color: #fff;
  display: flex; align-items: center; justify-content: center; cursor: pointer;
}
.picker-zoom-btn:hover { background: #4f46e5; }
.picker-info { padding: 8px; font-size: 12px; }
.var-lbl { color: #6366f1; font-weight: 500; }
.picker-sub { display: flex; gap: 4px; flex-wrap: wrap; font-size: 10px; color: var(--text-secondary, #6b7280); margin-top: 3px; }
.voice-ok { color: #059669; font-weight: 600; }

.modal-box {
  width: 480px; max-width: 96vw; max-height: 90vh; overflow-y: auto;
  background: var(--bg-surface, #fff); border-radius: 14px; padding: 20px;
}
.modal-box h3 { margin: 0 0 14px; font-size: 16px; }
.form-col { display: flex; flex-direction: column; gap: 10px; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
.seg-mini-switch { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }

@media (max-width: 1180px) {
  .ingest-grid, .export-grid, .seg-evidence-grid, .mem-premise-row { grid-template-columns: 1fr; }
  .dir-model-cards { grid-template-columns: 1fr; }
}
@media (max-width: 960px) {
  .studio-body, .seg-split { flex-direction: column; }
  .studio-body { overflow-y: auto; }
  .ep-rail, .seg-rail { width: 100%; max-height: none; position: static; overflow-y: visible; }
  .ep-list { overflow-y: visible; min-height: 0; }
  .studio-main { overflow-y: visible; flex: none; }
  .take-body { grid-template-columns: 1fr; }
}
</style>
