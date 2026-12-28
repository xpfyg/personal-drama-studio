<template>
  <div class="cast-panel">
    <div class="sub-tabs">
      <button class="sub-tab" :class="{ on: tab === 'chars' }" @click="tab = 'chars'">
        角色 ({{ characters.length }})
      </button>
      <button class="sub-tab" :class="{ on: tab === 'items' }" @click="tab = 'items'">
        服装道具 ({{ items.length }})
      </button>
      <button class="sub-tab" :class="{ on: tab === 'scenes' }" @click="tab = 'scenes'">
        场景 ({{ scenes.length }})
      </button>
      <button class="sub-tab" :class="{ on: tab === 'segment' }" @click="tab = 'segment'">
        当前段
      </button>
    </div>

    <!-- 角色清单 -->
    <div v-if="tab === 'chars'" class="tab-body">
      <div class="section-bar">
        <span class="hint-text">全剧各集共享角色定妆，后集 AI 识别同人将自动复用已绑形象</span>
        <button class="mini-btn" @click="$emit('addCharacter')">+ 新增角色</button>
      </div>

      <div v-if="!characters.length" class="empty-tip">
        暂无角色。可在步骤 ① 运行「AI 识别人物与场景」，或点击上方手动新增。
      </div>

      <div v-for="ch in characters" :key="ch.id" class="entity-card">
        <div class="entity-top">
          <button
            v-if="ch.thumb_path || ch.appearances?.length"
            type="button"
            class="avatar-btn"
            title="点击查看 1080P 高清出场帧与定位框"
            @click="openCharacterLightbox(ch)"
          >
            <img v-if="ch.thumb_path" :src="mediaUrl(ch.thumb_path)" class="avatar" />
            <div v-else class="avatar placeholder">{{ ch.name.slice(0, 1) }}</div>
            <span class="zoom-badge"><ZoomIn :size="12" /></span>
          </button>
          <div v-else class="avatar placeholder">{{ ch.name.slice(0, 1) }}</div>

          <div class="entity-meta">
            <input
              :value="ch.name"
              class="inline-name"
              @blur="e => patchChar(ch.id, { name: (e.target as HTMLInputElement).value })"
            />
            <div class="entity-sub">
              <button
                v-if="ch.appearances?.length"
                type="button"
                class="app-link"
                title="点击放大查看角色出场高清画面"
                @click="openCharacterLightbox(ch)"
              >
                {{ appearanceSummary(ch) }} · 看大图
              </button>
              <span v-else>出场 0 次</span>
            </div>
          </div>

          <button class="icon-del" title="删除角色" @click="$emit('deleteCharacter', ch.id)">
            <Trash2 :size="13" />
          </button>
        </div>

        <!-- 角色替换策略：换人 / 仅换装(保留原脸) / 保留原人 -->
        <div class="mode-pills">
          <button
            type="button"
            class="mode-pill"
            :class="{ on: charMode(ch) === 'replace_actor' }"
            title="替换人物五官与整体形象（若再绑定换装服装，新人物将穿上指定款式）"
            @click="patchChar(ch.id, { replace_mode: 'replace_actor' })"
          >
            换人
          </button>
          <button
            type="button"
            class="mode-pill"
            :class="{ on: charMode(ch) === 'wardrobe_only' }"
            title="电商模特换款：保留原片人物五官与发型，仅替换身上服装"
            @click="patchChar(ch.id, { replace_mode: 'wardrobe_only' })"
          >
            仅换装(保原脸)
          </button>
          <button
            type="button"
            class="mode-pill"
            :class="{ on: charMode(ch) === 'keep' }"
            title="保留原人物与原穿搭，仍可单独替换手持商品道具"
            @click="patchChar(ch.id, { replace_mode: 'keep' })"
          >
            保留原人
          </button>
        </div>

        <!-- 已关联给该角色的换装/手持道具快捷条 -->
        <div class="char-items-bar">
          <span
            v-for="bi in itemsBoundToChar(ch.id)"
            :key="bi.id"
            class="bound-item-chip"
            :class="{ off: !bi.replace_enabled }"
            @click="tab = 'items'"
          >
            {{ bi.item_type === 'wardrobe' ? '👗' : '📦' }}{{ bi.name }}
          </span>
          <button
            type="button"
            class="mini-link-btn"
            @click="addItemForChar(ch.id, 'wardrobe')"
          >
            + 换装
          </button>
          <button
            type="button"
            class="mini-link-btn"
            @click="addItemForChar(ch.id, 'prop')"
          >
            + 手持商品
          </button>
        </div>

        <input
          :value="ch.original_appearance"
          class="field-input"
          placeholder="原片衣着/外貌特征（用于 HappyWan 开场认人定位）"
          @blur="e => patchChar(ch.id, { original_appearance: (e.target as HTMLInputElement).value })"
        />

        <div v-if="characters.length > 1" class="merge-row">
          <span>合并到：</span>
          <select class="mini-select" @change="e => onMergeChar(ch.id, e)">
            <option value="">选择同一人物…</option>
            <option v-for="other in characters.filter(x => x.id !== ch.id)" :key="other.id" :value="other.id">
              {{ other.name }}
            </option>
          </select>
        </div>

        <div v-if="charMode(ch) !== 'keep'" class="target-box">
          <div
            class="target-preview"
            :class="{ zoomable: Boolean(ch.target_image_path) }"
            :title="ch.target_image_path ? '点击查看目标大图' : ''"
            @click="ch.target_image_path && openImageLightbox(ch.target_image_path, `${ch.name} · ${charMode(ch) === 'wardrobe_only' ? '目标换装服装图' : '目标定妆图'}`, ch.target_description)"
          >
            <img v-if="ch.target_image_path" :src="mediaUrl(ch.target_image_path)" class="target-img" />
            <span v-if="ch.target_image_path" class="zoom-badge"><ZoomIn :size="12" /></span>
            <div v-else class="target-empty">
              {{ ch.target_task_id ? 'AI 生图中…' : (charMode(ch) === 'wardrobe_only' ? '传服装图或在服装道具Tab绑定' : '待设置目标定妆图') }}
            </div>
          </div>
          <div class="target-controls">
            <textarea
              :value="ch.target_description"
              rows="2"
              class="field-textarea"
              :placeholder="charMode(ch) === 'wardrobe_only' ? '目标服装款式与面料描述（如：米白色法式泡泡袖亚麻连衣裙）' : '目标角色形象描述（如：银发未来感机能夹克青年）'"
              @blur="e => patchChar(ch.id, { target_description: (e.target as HTMLTextAreaElement).value })"
            />
            <div class="target-btns">
              <button class="mini-btn accent-btn" @click="openCastAssetPicker(ch.id)">演职员资产库选角</button>
              <label class="mini-btn">
                {{ charMode(ch) === 'wardrobe_only' ? '上传服装图' : '上传图' }}
                <input type="file" accept="image/*" hidden @change="e => onUploadTarget('char', ch.id, e)" />
              </label>
              <button class="mini-btn" :disabled="Boolean(ch.target_task_id)" @click="onGenerateTarget('char', ch)">
                {{ ch.target_task_id ? '生成中…' : 'AI 生成图' }}
              </button>
              <button class="mini-btn" @click="openLibraryPicker('char', ch.id)">剧目角色库</button>
            </div>
          </div>
        </div>

        <!-- 角色音色参考与说话人槽位（供模式 A HappyWan 原生克隆配音） -->
        <div class="voice-row-card">
          <div class="voice-row-head">
            <span class="voice-lbl">🎙 角色参考音色（模式 A 原生克隆）</span>
            <input
              :value="ch.speaker_label || ''"
              class="speaker-mini-input"
              placeholder="台词说话人标识(如 jon)"
              @blur="e => patchChar(ch.id, { speaker_label: (e.target as HTMLInputElement).value })"
            />
          </div>
          <audio v-if="ch.voice_audio_path" :src="mediaUrl(ch.voice_audio_path)" controls class="mini-audio-player" />
          <div class="voice-row-btns">
            <label class="mini-btn">
              {{ ch.voice_audio_path ? '替换音色' : '上传音色 (2–6s)' }}
              <input type="file" accept="audio/*,.mp3,.wav,.m4a,.aac" hidden @change="e => onUploadCharVoice(ch.id, e)" />
            </label>
            <button
              v-if="activeEpisodeId"
              type="button"
              class="mini-btn"
              title="从本集导入的译制干声自动截取该角色清晰发言切片"
              @click="onAutoExtractCharVoice(ch.id)"
            >
              干声自动切片
            </button>
            <button
              v-if="ch.voice_audio_path"
              type="button"
              class="mini-btn"
              @click="onClearCharVoice(ch.id)"
            >
              清除
            </button>
          </div>
        </div>

        <!-- 场次自动适配服装定妆图（Costume Look Sheets） -->
        <div v-if="ch.look_sheets?.length" class="look-sheets-box">
          <div class="look-sheets-title">👗 场次适配造型定妆图 ({{ ch.look_sheets.length }})</div>
          <div class="look-sheets-strip">
            <div
              v-for="ls in ch.look_sheets"
              :key="ls.tag"
              class="look-chip"
              @click="ls.imagePath && openImageLightbox(ls.imagePath, `${ch.name} · ${ls.label}`, ls.outfitDesc)"
            >
              <img v-if="ls.imagePath" :src="mediaUrl(ls.imagePath)" class="look-thumb" />
              <span class="look-lbl">{{ ls.label }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 服装与商品道具清单（电商换装 / 手持商品 / 独立桌面特写商品复刻） -->
    <div v-else-if="tab === 'items'" class="tab-body">
      <div class="section-bar">
        <span class="hint-text">支持电商商品白底图与服装平铺图直接复刻，跨集自动复用</span>
      </div>
      <div class="item-add-row">
        <button class="mini-btn accent-btn" @click="$emit('addItem', { item_type: 'wardrobe', bound_character_id: characters[0]?.id ?? null })">
          + 新增换装服装
        </button>
        <button class="mini-btn accent-btn" @click="$emit('addItem', { item_type: 'prop', bound_character_id: null })">
          + 新增商品 / 道具
        </button>
      </div>

      <div v-if="!items.length" class="empty-tip">
        暂无服装或商品道具。可点击上方新增，或在播放器中点「框选人物/道具」直接框出原片商品。
      </div>

      <div v-for="it in items" :key="it.id" class="entity-card">
        <div class="entity-top">
          <button
            v-if="it.thumb_path || it.appearances?.length"
            type="button"
            class="avatar-btn"
            title="点击查看 1080P 原片定位大图"
            @click="openCharacterLightbox(it)"
          >
            <img v-if="it.thumb_path" :src="mediaUrl(it.thumb_path)" class="avatar" />
            <div v-else class="avatar placeholder">{{ it.item_type === 'wardrobe' ? '衣' : '物' }}</div>
            <span class="zoom-badge"><ZoomIn :size="12" /></span>
          </button>
          <div v-else class="avatar placeholder">{{ it.item_type === 'wardrobe' ? '衣' : '物' }}</div>

          <div class="entity-meta">
            <input
              :value="it.name"
              class="inline-name"
              @blur="e => patchItem(it.id, { name: (e.target as HTMLInputElement).value })"
            />
            <div class="entity-sub">
              <span class="type-pill" :class="it.item_type">
                {{ it.item_type === 'wardrobe' ? '👗 服装换装' : '📦 商品/道具' }}
              </span>
              <label class="switch-inline">
                <input
                  type="checkbox"
                  :checked="it.replace_enabled"
                  @change="e => patchItem(it.id, { replace_enabled: (e.target as HTMLInputElement).checked })"
                />
                启用替换
              </label>
            </div>
          </div>

          <button class="icon-del" title="删除" @click="$emit('deleteItem', it.id)">
            <Trash2 :size="13" />
          </button>
        </div>

        <div class="row-2">
          <select
            class="mini-select"
            :value="it.item_type"
            @change="e => patchItem(it.id, { item_type: (e.target as HTMLSelectElement).value })"
          >
            <option value="wardrobe">类型：👗 服装换装</option>
            <option value="prop">类型：📦 商品/道具</option>
          </select>
          <select
            class="mini-select"
            :value="it.bound_character_id || ''"
            @change="e => patchItem(it.id, { bound_character_id: Number((e.target as HTMLSelectElement).value) || null })"
          >
            <option value="">{{ it.item_type === 'wardrobe' ? '独立展示服装（无模特）' : '独立画面商品 / 桌面特写' }}</option>
            <option v-for="ch in characters" :key="ch.id" :value="ch.id">
              {{ it.item_type === 'wardrobe' ? `穿在：${ch.name}` : `手持/使用：${ch.name}` }}
            </option>
          </select>
        </div>

        <input
          :value="it.original_description"
          class="field-input"
          :placeholder="it.item_type === 'wardrobe' ? '原片被替换旧衣服特征（如：灰色短袖T恤、牛仔背带裤）' : '原片被替换旧道具/商品特征（如：右手持握的黑色对讲机、桌上白色瓶子）'"
          @blur="e => patchItem(it.id, { original_description: (e.target as HTMLInputElement).value })"
        />

        <div v-if="it.replace_enabled" class="target-box">
          <div
            class="target-preview"
            :class="{ zoomable: Boolean(it.target_image_path) }"
            :title="it.target_image_path ? '点击查看目标商品/服装大图' : ''"
            @click="it.target_image_path && openImageLightbox(it.target_image_path, `${it.name} · 目标${it.item_type === 'wardrobe' ? '服装' : '商品'}图`, it.target_description)"
          >
            <img v-if="it.target_image_path" :src="mediaUrl(it.target_image_path)" class="target-img" />
            <span v-if="it.target_image_path" class="zoom-badge"><ZoomIn :size="12" /></span>
            <div v-else class="target-empty">
              {{ it.target_task_id ? 'AI 生图中…' : (it.item_type === 'wardrobe' ? '上传服装商品图' : '上传白底商品图') }}
            </div>
          </div>
          <div class="target-controls">
            <textarea
              :value="it.target_description"
              rows="2"
              class="field-textarea"
              :placeholder="it.item_type === 'wardrobe' ? '目标服装材质/版型描述（如：法式米白收腰连衣裙，珍珠扣）' : '目标电商商品外观/材质描述（如：哑光银色圆柱形保温杯，黑色旋盖）'"
              @blur="e => patchItem(it.id, { target_description: (e.target as HTMLTextAreaElement).value })"
            />
            <div class="target-btns">
              <label class="mini-btn">
                上传商品图
                <input type="file" accept="image/*" hidden @change="e => onUploadTarget('item', it.id, e)" />
              </label>
              <button class="mini-btn" :disabled="Boolean(it.target_task_id)" @click="onGenerateTarget('item', it)">
                {{ it.target_task_id ? '生成中…' : 'AI 生成白底图' }}
              </button>
              <button class="mini-btn" @click="openLibraryPicker('item', it.id)">从资产库导入</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 场景清单（可选） -->
    <div v-else-if="tab === 'scenes'" class="tab-body">
      <div class="section-bar">
        <span class="hint-text">场景替换默认关闭；关闭时将保留原片场景与陈设。</span>
        <button class="mini-btn" @click="$emit('addScene')">+ 新增场景</button>
      </div>

      <div v-if="!scenes.length" class="empty-tip">
        暂无场景。可在步骤 ① 运行 AI 识别，或手动新增。
      </div>

      <div v-for="sc in scenes" :key="sc.id" class="entity-card">
        <div class="entity-top">
          <button
            v-if="sc.thumb_path"
            type="button"
            class="avatar-btn"
            title="点击查看原片场景高清大图"
            @click="openImageLightbox(sc.thumb_path, `${sc.name} · 原片场景`, sc.original_description)"
          >
            <img :src="mediaUrl(sc.thumb_path)" class="avatar" />
            <span class="zoom-badge"><ZoomIn :size="12" /></span>
          </button>
          <div v-else class="avatar placeholder">景</div>

          <div class="entity-meta">
            <input
              :value="sc.name"
              class="inline-name"
              @blur="e => patchScene(sc.id, { name: (e.target as HTMLInputElement).value })"
            />
            <div class="entity-sub">
              <label class="switch-inline">
                <input
                  type="checkbox"
                  :checked="sc.replace_enabled"
                  @change="e => patchScene(sc.id, { replace_enabled: (e.target as HTMLInputElement).checked })"
                />
                启用场景替换
              </label>
            </div>
          </div>

          <button class="icon-del" title="删除场景" @click="$emit('deleteScene', sc.id)">
            <Trash2 :size="13" />
          </button>
        </div>

        <div v-if="sc.replace_enabled" class="target-box">
          <div
            class="target-preview"
            :class="{ zoomable: Boolean(sc.target_image_path) }"
            :title="sc.target_image_path ? '点击查看目标场景大图' : ''"
            @click="sc.target_image_path && openImageLightbox(sc.target_image_path, `${sc.name} · 目标场景图`, sc.target_description)"
          >
            <img v-if="sc.target_image_path" :src="mediaUrl(sc.target_image_path)" class="target-img" />
            <span v-if="sc.target_image_path" class="zoom-badge"><ZoomIn :size="12" /></span>
            <div v-else class="target-empty">
              {{ sc.target_task_id ? 'AI 生图中…' : '待设置目标场景图' }}
            </div>
          </div>
          <div class="target-controls">
            <textarea
              :value="sc.target_description"
              rows="2"
              class="field-textarea"
              placeholder="目标场景描述（如：雨夜赛博朋克霓虹街头，冷蓝湿滑反光）"
              @blur="e => patchScene(sc.id, { target_description: (e.target as HTMLTextAreaElement).value })"
            />
            <div class="target-btns">
              <button
                class="mini-btn accent-btn"
                :disabled="Boolean(sc.target_task_id) || generatingSceneMasterId === sc.id"
                @click="onGenerateLocalizedSceneMaster(sc.id)"
              >
                {{ generatingSceneMasterId === sc.id || sc.target_task_id ? '母版生成中…' : 'AI 本土化空景母版' }}
              </button>
              <label class="mini-btn">
                上传图
                <input type="file" accept="image/*" hidden @change="e => onUploadTarget('scene', sc.id, e)" />
              </label>
              <button class="mini-btn" @click="openLibraryPicker('scene', sc.id)">从场景库导入</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 当前段绑定与人物定位 -->
    <div v-else class="tab-body">
      <div v-if="!segment" class="empty-tip">请先在左侧选择一个分段</div>
      <template v-else>
        <div class="sub-block">
          <div class="block-title">片段 #{{ segment.idx }} 所属场景</div>
          <div class="row-2">
            <select
              class="mini-select"
              :value="segment.scene_id || ''"
              @change="e => $emit('patchSegment', segment.id, { scene_id: Number((e.target as HTMLSelectElement).value) || null })"
            >
              <option value="">未指定场景</option>
              <option v-for="sc in scenes" :key="sc.id" :value="sc.id">
                {{ sc.name }} ({{ sc.replace_enabled ? '替换' : '保留原景' }})
              </option>
            </select>
            <select
              class="mini-select"
              :value="segment.scene_override_mode || 'inherit'"
              @change="e => $emit('patchSegment', segment.id, { scene_override_mode: (e.target as HTMLSelectElement).value })"
            >
              <option value="inherit">跟随所属场景设置</option>
              <option value="keep_original">本段强制保留原场景</option>
            </select>
          </div>
        </div>

        <div class="sub-block">
          <div class="block-title-row">
            <span class="block-title">片段 #{{ segment.idx }} 出场人物定位</span>
            <button
              class="mini-btn"
              :disabled="redetecting"
              title="结合当前角色头像对照表重新识别本段"
              @click="$emit('redetectSegment', segment.id)"
            >
              {{ redetecting ? '重认中…' : 'AI 带角色库重认本段' }}
            </button>
          </div>

          <div v-for="(b, idx) in segment.bindings" :key="`${b.characterId}-${idx}`" class="binding-card">
            <div class="binding-head">
              <select
                class="mini-select char-swap-select"
                :value="b.characterId"
                @change="e => updateBinding(idx, { characterId: Number((e.target as HTMLSelectElement).value) })"
              >
                <option v-for="ch in characters" :key="ch.id" :value="ch.id">
                  {{ ch.name }}{{ ch.target_image_path ? ' ✓' : '' }}
                </option>
              </select>
              <button
                type="button"
                class="mini-btn time-chip"
                title="跳转到此人物所在的视频时刻"
                @click="$emit('seekToTime', b.anchorTimeSec ?? 0)"
              >
                @{{ Number(b.anchorTimeSec ?? 0).toFixed(1) }}s
              </button>
              <button class="icon-del" title="解绑" @click="removeBinding(idx)"><Trash2 :size="12" /></button>
            </div>
            <select
              class="mini-select"
              :value="b.screenPosition || '居中'"
              @change="e => updateBinding(idx, { screenPosition: (e.target as HTMLSelectElement).value })"
            >
              <option value="左侧">画面左侧</option>
              <option value="左中">画面左中</option>
              <option value="居中">画面居中</option>
              <option value="右中">画面右中</option>
              <option value="右侧">画面右侧</option>
            </select>
            <input
              :value="b.originalAppearance || ''"
              class="field-input"
              placeholder="本段原片衣着定位（留空则继承角色默认）"
              @blur="e => updateBinding(idx, { originalAppearance: (e.target as HTMLInputElement).value })"
            />
          </div>

          <div v-if="unboundCharacters.length" class="add-bind-row">
            <select v-model="addBindCharId" class="mini-select">
              <option value="">添加出场人物…</option>
              <option v-for="ch in unboundCharacters" :key="ch.id" :value="ch.id">{{ ch.name }}</option>
            </select>
            <button class="mini-btn" :disabled="!addBindCharId" @click="addBinding">绑定</button>
          </div>
        </div>

        <!-- 本段服装与商品道具控制（自动继承角色绑定 + 支持纯商品特写镜手动添加） -->
        <div class="sub-block">
          <div class="block-title">片段 #{{ segment.idx }} 服装与商品道具</div>

          <div v-if="inheritedCharItems.length" class="inherited-list">
            <label
              v-for="it in inheritedCharItems"
              :key="`inh-${it.id}`"
              class="inherited-row"
            >
              <input
                type="checkbox"
                :checked="!isItemDisabledInSegment(it.id)"
                @change="e => toggleInheritedItemInSegment(it.id, (e.target as HTMLInputElement).checked)"
              />
              <span>
                {{ it.item_type === 'wardrobe' ? '👗' : '📦' }}
                <strong>{{ it.name }}</strong>
                <em class="muted-mini">（随 {{ charName(it.bound_character_id) }} 自动生效）</em>
              </span>
            </label>
          </div>

          <div
            v-for="(ib, idx) in activeExplicitItemBindings"
            :key="`ib-${ib.itemId}-${idx}`"
            class="binding-card"
          >
            <div class="binding-head">
              <span class="item-bind-name">
                {{ itemObj(ib.itemId)?.item_type === 'wardrobe' ? '👗' : '📦' }}
                {{ itemObj(ib.itemId)?.name || `商品#${ib.itemId}` }}
              </span>
              <button
                type="button"
                class="mini-btn time-chip"
                @click="$emit('seekToTime', ib.anchorTimeSec ?? 0)"
              >
                @{{ Number(ib.anchorTimeSec ?? 0).toFixed(1) }}s
              </button>
              <button class="icon-del" title="解绑" @click="removeItemBinding(ib.itemId)"><Trash2 :size="12" /></button>
            </div>
            <select
              class="mini-select"
              :value="ib.screenPosition || '居中'"
              @change="e => updateItemBinding(ib.itemId, { screenPosition: (e.target as HTMLSelectElement).value })"
            >
              <option value="左侧">画面左侧</option>
              <option value="左中">画面左中</option>
              <option value="居中">画面居中</option>
              <option value="右中">画面右中</option>
              <option value="右侧">画面右侧</option>
            </select>
            <input
              :value="ib.originalDescription || ''"
              class="field-input"
              placeholder="本段原商品/服装位置特征（留空则继承默认）"
              @blur="e => updateItemBinding(ib.itemId, { originalDescription: (e.target as HTMLInputElement).value })"
            />
          </div>

          <div v-if="addableItemsForSegment.length" class="add-bind-row">
            <select v-model="addBindItemId" class="mini-select">
              <option value="">添加本段展示商品 / 服装…</option>
              <option v-for="it in addableItemsForSegment" :key="it.id" :value="it.id">
                {{ it.item_type === 'wardrobe' ? '👗 ' : '📦 ' }}{{ it.name }}
              </option>
            </select>
            <button class="mini-btn" :disabled="!addBindItemId" @click="addItemBinding">绑定</button>
          </div>
        </div>
      </template>
    </div>

    <!-- 独立演职员表资产库 / 工作台资产库导入弹窗 -->
    <div v-if="pickerOpen" class="modal-mask" @click.self="pickerOpen = false">
      <div class="modal-box picker-wide">
        <h3>
          {{ pickerKind === 'cast_asset'
            ? '从独立「演职员表资产库」选角（自动带入形象与默认音色）'
            : (pickerKind === 'char' ? '从剧目角色库导入（只读）' : (pickerKind === 'item' ? '从工作台道具库 / 造型卡导入（只读）' : '从工作台场景库导入（只读）')) }}
        </h3>

        <div v-if="pickerKind === 'cast_asset'" class="cast-picker-bar">
          <input v-model.trim="castSearch" class="field-input" placeholder="搜索演员名、英文名、标签或外貌…" />
          <div class="cast-role-chips">
            <button type="button" class="mini-btn" :class="{ 'accent-btn': castRoleFilter === 'ALL' }" @click="castRoleFilter = 'ALL'">全部</button>
            <button
              v-for="r in (libraryAssets.cast_roles || ['女主', '男主', '女反', '男反', '女配', '男配'])"
              :key="r"
              type="button"
              class="mini-btn"
              :class="{ 'accent-btn': castRoleFilter === r }"
              @click="castRoleFilter = r"
            >
              {{ r }}
            </button>
          </div>
        </div>

        <div v-if="!pickerList.length" class="empty-tip">暂无可导入的资产（可先前往顶部「资产库」同步或上传）</div>
        <div v-else class="lib-grid">
          <div v-for="item in pickerList" :key="item.id" class="lib-card" @click="selectLibraryItem(item)">
            <div class="lib-img-wrap">
              <img :src="mediaUrl(item.image_url)" class="lib-img" />
              <button
                type="button"
                class="lib-zoom-btn"
                title="放大预览"
                @click.stop="openImageLightbox(item.image_url, item.name, item.drama_title || item.appearance)"
              >
                <ZoomIn :size="13" />
              </button>
            </div>
            <div class="lib-name">{{ item.name }}<span v-if="item.en_name" class="lib-en"> · {{ item.en_name }}</span></div>
            <div class="lib-drama">
              {{ item.role ? `${item.role} · ${item.series || '通用'}${item.voice_audio_url ? ' · 🎙含音色' : ''}` : item.drama_title }}
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="pickerOpen = false">关闭</button>
        </div>
      </div>
    </div>

    <!-- 高清大图预览灯箱（角色 1080P 出场帧 / 定妆图 / 场景图） -->
    <ReplaceImageLightbox
      :project-id="projectId"
      :item="lightboxItem"
      @close="lightboxItem = null"
      @jump="(segId, sec, epId) => $emit('jumpToAppearance', segId, sec, epId)"
    />
  </div>
</template>

<script setup lang="ts">
import { Trash2, ZoomIn } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import ReplaceImageLightbox, { type ReplaceLightboxItem } from './ReplaceImageLightbox.vue'
import { mediaUrl, replaceAPI } from '~/composables/useReplaceApi'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = defineProps<{
  projectId: number
  activeEpisodeId?: number | null
  characters: any[]
  items: any[]
  scenes: any[]
  segment: any | null
  libraryAssets: {
    characters: any[]
    scenes: any[]
    props?: any[]
    stylings?: any[]
    cast_assets?: any[]
    cast_roles?: string[]
  }
  redetecting?: boolean
}>()

const emit = defineEmits<{
  (e: 'refresh'): void
  (e: 'addCharacter'): void
  (e: 'deleteCharacter', id: number): void
  (e: 'addItem', payload: { item_type: 'wardrobe' | 'prop'; bound_character_id?: number | null }): void
  (e: 'deleteItem', id: number): void
  (e: 'addScene'): void
  (e: 'deleteScene', id: number): void
  (e: 'patchSegment', sid: number, payload: Record<string, any>): void
  (e: 'redetectSegment', sid: number): void
  (e: 'seekToTime', sec: number): void
  (e: 'jumpToAppearance', segmentId: number, sec: number, episodeId?: number): void
}>()

const tab = ref<'chars' | 'items' | 'scenes' | 'segment'>('chars')
const addBindCharId = ref<number | ''>('')
const addBindItemId = ref<number | ''>('')
const pickerOpen = ref(false)
const pickerKind = ref<'cast_asset' | 'char' | 'scene' | 'item'>('cast_asset')
const pickerTargetId = ref<number>(0)
const castRoleFilter = ref('ALL')
const castSearch = ref('')
const generatingSceneMasterId = ref<number | null>(null)
const lightboxItem = ref<ReplaceLightboxItem | null>(null)

useDismissibleLayer({
  open: pickerOpen,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { pickerOpen.value = false },
})

function charMode(ch: any): 'replace_actor' | 'wardrobe_only' | 'keep' {
  if (ch?.replace_mode === 'wardrobe_only') return 'wardrobe_only'
  if (ch?.replace_mode === 'keep') return 'keep'
  if (ch?.replace_mode === 'replace_actor') return 'replace_actor'
  return ch?.replace_enabled === false ? 'keep' : 'replace_actor'
}

function itemsBoundToChar(cid: number): any[] {
  return (props.items || []).filter(it => Number(it.bound_character_id) === Number(cid))
}

function addItemForChar(cid: number, itemType: 'wardrobe' | 'prop') {
  emit('addItem', { item_type: itemType, bound_character_id: cid })
  tab.value = 'items'
}

function openCharacterLightbox(ch: any) {
  lightboxItem.value = { kind: 'character', character: ch }
}

function openImageLightbox(src: string, title: string, subtitle?: string) {
  if (!src) return
  lightboxItem.value = { kind: 'image', src, title, subtitle }
}

function appearanceSummary(ch: any): string {
  const apps: any[] = Array.isArray(ch.appearances) ? ch.appearances : []
  if (!apps.length) return '出场 0 次'
  if (props.activeEpisodeId && apps.some(a => a.episodeId)) {
    const inEp = apps.filter(a => Number(a.episodeId) === Number(props.activeEpisodeId)).length
    if (inEp !== apps.length) {
      return `本集 ${inEp} 次 / 全剧 ${apps.length} 次`
    }
  }
  return `出场 ${apps.length} 次`
}

const charMap = computed(() => new Map(props.characters.map(c => [c.id, c])))
const itemMap = computed(() => new Map((props.items || []).map(it => [it.id, it])))
const pickerList = computed(() => {
  if (pickerKind.value === 'cast_asset') {
    const q = castSearch.value.toLowerCase()
    return (props.libraryAssets.cast_assets || []).filter((a: any) => {
      if (castRoleFilter.value !== 'ALL' && a.role !== castRoleFilter.value) return false
      if (q) {
        const hay = `${a.name} ${a.en_name || ''} ${a.role || ''} ${a.series || ''} ${(a.tags || []).join(' ')} ${a.appearance || ''} ${a.outfit || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }
  if (pickerKind.value === 'char') return props.libraryAssets.characters || []
  if (pickerKind.value === 'scene') return props.libraryAssets.scenes || []
  return [...(props.libraryAssets.props || []), ...(props.libraryAssets.stylings || [])]
})

const unboundCharacters = computed(() => {
  const bound = new Set((props.segment?.bindings || []).map((b: any) => b.characterId))
  return props.characters.filter(c => !bound.has(c.id))
})

const activeExplicitItemBindings = computed(() =>
  (props.segment?.item_bindings || []).filter((b: any) => !b.disabled),
)

const inheritedCharItems = computed(() => {
  const appearingCharIds = new Set((props.segment?.bindings || []).map((b: any) => Number(b.characterId)))
  const explicitActiveIds = new Set(activeExplicitItemBindings.value.map((b: any) => Number(b.itemId)))
  return (props.items || []).filter(
    it => it.replace_enabled && it.bound_character_id && appearingCharIds.has(Number(it.bound_character_id)) && !explicitActiveIds.has(it.id),
  )
})

const addableItemsForSegment = computed(() => {
  const explicitActiveIds = new Set(activeExplicitItemBindings.value.map((b: any) => Number(b.itemId)))
  const inheritedIds = new Set(inheritedCharItems.value.map(it => it.id))
  return (props.items || []).filter(it => !explicitActiveIds.has(it.id) && !inheritedIds.has(it.id))
})

function itemObj(id: number): any {
  return itemMap.value.get(Number(id))
}

function isItemDisabledInSegment(itemId: number): boolean {
  return (props.segment?.item_bindings || []).some((b: any) => Number(b.itemId) === Number(itemId) && b.disabled)
}

function toggleInheritedItemInSegment(itemId: number, enabled: boolean) {
  if (!props.segment) return
  const cur: any[] = (props.segment.item_bindings || []).filter((b: any) => Number(b.itemId) !== Number(itemId))
  if (!enabled) cur.push({ itemId, disabled: true })
  emit('patchSegment', props.segment.id, { item_bindings: cur })
}

function updateItemBinding(itemId: number, patch: Record<string, any>) {
  if (!props.segment) return
  const next = (props.segment.item_bindings || []).map((b: any) =>
    Number(b.itemId) === Number(itemId) ? { ...b, ...patch } : b,
  )
  emit('patchSegment', props.segment.id, { item_bindings: next })
}

function removeItemBinding(itemId: number) {
  if (!props.segment) return
  const next = (props.segment.item_bindings || []).filter((b: any) => Number(b.itemId) !== Number(itemId))
  emit('patchSegment', props.segment.id, { item_bindings: next })
}

function addItemBinding() {
  if (!props.segment || !addBindItemId.value) return
  const it = itemObj(Number(addBindItemId.value))
  if (!it) return
  const cur = (props.segment.item_bindings || []).filter((b: any) => Number(b.itemId) !== it.id)
  cur.push({
    itemId: it.id,
    screenPosition: '居中',
    originalDescription: it.original_description || '',
    disabled: false,
  })
  addBindItemId.value = ''
  emit('patchSegment', props.segment.id, { item_bindings: cur })
}

function charName(id: number): string {
  return charMap.value.get(id)?.name || `角色#${id}`
}

async function patchChar(cid: number, payload: Record<string, any>) {
  try {
    await replaceAPI.patchCharacter(props.projectId, cid, payload)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '保存角色失败')
  }
}

async function patchScene(sid: number, payload: Record<string, any>) {
  try {
    await replaceAPI.patchScene(props.projectId, sid, payload)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '保存场景失败')
  }
}

async function patchItem(iid: number, payload: Record<string, any>) {
  try {
    await replaceAPI.patchItem(props.projectId, iid, payload)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '保存服装/道具失败')
  }
}

async function onMergeChar(sourceId: number, ev: Event) {
  const targetId = Number((ev.target as HTMLSelectElement).value)
  if (!targetId) return
  try {
    await replaceAPI.mergeCharacters(props.projectId, sourceId, targetId)
    toast.success('已合并为同一角色')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '合并失败')
  }
}

async function onUploadTarget(kind: 'char' | 'scene' | 'item', id: number, ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    const up = await replaceAPI.uploadImage(file)
    if (kind === 'char') {
      await replaceAPI.setCharacterTarget(props.projectId, id, { mode: 'upload', image_path: up.path })
    } else if (kind === 'item') {
      await replaceAPI.setItemTarget(props.projectId, id, { mode: 'upload', image_path: up.path })
    } else {
      await replaceAPI.setSceneTarget(props.projectId, id, { mode: 'upload', image_path: up.path })
    }
    toast.success('目标参考图已上传')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  }
}

async function onGenerateTarget(kind: 'char' | 'scene' | 'item', entity: any) {
  const desc = String(entity.target_description || '').trim()
  if (!desc) {
    toast.warning('请先填写目标描述后再生成参考图')
    return
  }
  try {
    if (kind === 'char') {
      await replaceAPI.setCharacterTarget(props.projectId, entity.id, { mode: 'generate', prompt: desc })
    } else if (kind === 'item') {
      await replaceAPI.setItemTarget(props.projectId, entity.id, { mode: 'generate', prompt: desc })
    } else {
      await replaceAPI.setSceneTarget(props.projectId, entity.id, { mode: 'generate', prompt: desc })
    }
    toast.success('已提交 AI 参考图生成任务')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '提交生图失败')
  }
}

function openCastAssetPicker(targetId: number) {
  pickerKind.value = 'cast_asset'
  pickerTargetId.value = targetId
  castRoleFilter.value = 'ALL'
  castSearch.value = ''
  pickerOpen.value = true
}

function openLibraryPicker(kind: 'char' | 'scene' | 'item', targetId: number) {
  pickerKind.value = kind
  pickerTargetId.value = targetId
  pickerOpen.value = true
}

async function onUploadCharVoice(cid: number, ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    await replaceAPI.uploadCharacterVoice(props.projectId, cid, file)
    toast.success('角色参考音色已上传')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '上传音色失败')
  }
}

async function onClearCharVoice(cid: number) {
  try {
    await replaceAPI.clearCharacterVoice(props.projectId, cid)
    toast.success('已清除角色参考音色')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '清除失败')
  }
}

async function onAutoExtractCharVoice(cid: number) {
  if (!props.activeEpisodeId) return
  try {
    await replaceAPI.autoExtractCharacterVoices(props.projectId, cid, props.activeEpisodeId)
    toast.success('已尝试从本集译制干声切片提取角色音色')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '自动切片失败')
  }
}

async function onGenerateLocalizedSceneMaster(sid: number) {
  generatingSceneMasterId.value = sid
  try {
    await replaceAPI.generateSceneMaster(props.projectId, sid, props.activeEpisodeId)
    toast.success('本土化空景母版已生成')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '生成本土化空景母版失败')
  } finally {
    generatingSceneMasterId.value = null
  }
}

async function selectLibraryItem(item: any) {
  try {
    if (pickerKind.value === 'cast_asset') {
      await replaceAPI.setCharacterTarget(props.projectId, pickerTargetId.value, {
        mode: 'cast_asset',
        cast_asset_id: item.id,
      })
    } else if (pickerKind.value === 'char') {
      await replaceAPI.setCharacterTarget(props.projectId, pickerTargetId.value, {
        mode: 'library',
        library_character_id: item.id,
      })
    } else if (pickerKind.value === 'item') {
      await replaceAPI.setItemTarget(props.projectId, pickerTargetId.value, {
        mode: 'library',
        library_item_id: item.id,
        source_table: item.source_table || 'prop',
      })
    } else {
      await replaceAPI.setSceneTarget(props.projectId, pickerTargetId.value, {
        mode: 'library',
        library_scene_id: item.id,
      })
    }
    pickerOpen.value = false
    toast.success(`已导入「${item.name}」`)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '导入失败')
  }
}

function updateBinding(idx: number, patch: Record<string, any>) {
  if (!props.segment) return
  const next = (props.segment.bindings || []).map((b: any, i: number) => (i === idx ? { ...b, ...patch } : b))
  emit('patchSegment', props.segment.id, { bindings: next })
}

function removeBinding(idx: number) {
  if (!props.segment) return
  const next = (props.segment.bindings || []).filter((_: any, i: number) => i !== idx)
  emit('patchSegment', props.segment.id, { bindings: next })
}

function addBinding() {
  if (!props.segment || !addBindCharId.value) return
  const ch = charMap.value.get(Number(addBindCharId.value))
  if (!ch) return
  const next = [
    ...(props.segment.bindings || []),
    {
      characterId: ch.id,
      orientation: ch.default_orientation || 'front',
      screenPosition: '居中',
      originalAppearance: ch.original_appearance || '',
    },
  ]
  addBindCharId.value = ''
  emit('patchSegment', props.segment.id, { bindings: next })
}
</script>

<style scoped>
.cast-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sub-tabs {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 3px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 3px;
}
.sub-tab {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 11px;
  padding: 5px 4px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.mode-pills {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 2px;
  border-radius: 7px;
  background: var(--bg-0);
  border: 1px solid var(--border);
}
.mode-pill {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 11px;
  padding: 4px 4px;
  border-radius: 5px;
  cursor: pointer;
}
.mode-pill.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.char-items-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.bound-item-chip {
  font-size: 10.5px;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
  cursor: pointer;
}
.bound-item-chip.off {
  opacity: 0.5;
  text-decoration: line-through;
}
.mini-link-btn {
  border: 1px dashed var(--border);
  background: transparent;
  color: var(--accent);
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  cursor: pointer;
}
.mini-link-btn:hover {
  border-color: var(--accent);
}
.item-add-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.accent-btn {
  border-color: var(--accent) !important;
  color: var(--accent) !important;
  font-weight: 600;
}
.type-pill {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  font-weight: 600;
}
.type-pill.wardrobe {
  background: rgba(168, 85, 247, 0.14);
  color: #9333ea;
}
.type-pill.prop {
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
}
.inherited-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
  border-radius: 8px;
  background: var(--bg-1);
  border: 1px solid var(--border);
}
.voice-row-card {
  padding: 7px 8px;
  border-radius: 8px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.voice-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.voice-lbl {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-2);
}
.speaker-mini-input {
  width: 115px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 11px;
}
.mini-audio-player {
  width: 100%;
  height: 28px;
}
.voice-row-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.look-sheets-box {
  padding: 7px 8px;
  border-radius: 8px;
  background: rgba(168, 85, 247, 0.06);
  border: 1px solid rgba(168, 85, 247, 0.22);
}
.look-sheets-title {
  font-size: 11px;
  font-weight: 600;
  color: #9333ea;
  margin-bottom: 5px;
}
.look-sheets-strip {
  display: flex;
  gap: 6px;
  overflow-x: auto;
}
.look-chip {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  cursor: pointer;
  flex-shrink: 0;
}
.look-thumb {
  width: 48px;
  height: 64px;
  object-fit: cover;
  border-radius: 5px;
  border: 1px solid var(--border);
}
.look-lbl {
  font-size: 10px;
  color: var(--text-2);
  max-width: 56px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.picker-wide {
  width: 680px !important;
  max-width: 94vw !important;
}
.cast-picker-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
}
.cast-role-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.lib-en {
  font-weight: 400;
  color: var(--text-3);
  font-size: 11px;
}
.inherited-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-1);
  cursor: pointer;
}
.muted-mini {
  font-style: normal;
  color: var(--text-3);
  font-size: 10.5px;
}
.item-bind-name {
  font-weight: 600;
  color: var(--text-1);
  flex: 1;
}
.sub-tab.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.tab-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.section-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.hint-text {
  font-size: 11.5px;
  color: var(--text-3);
}
.empty-tip {
  padding: 18px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--text-3);
  border: 1px dashed var(--border);
  border-radius: 8px;
}
.entity-card {
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.entity-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.avatar-btn {
  position: relative;
  padding: 0;
  border: none;
  background: transparent;
  cursor: zoom-in;
  flex-shrink: 0;
  border-radius: 8px;
  overflow: hidden;
  display: block;
}
.avatar {
  width: 48px;
  height: 48px;
  border-radius: 8px;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--bg-2);
  display: block;
}
.zoom-badge {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.68);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  transition: opacity 0.14s ease;
  pointer-events: none;
}
.avatar-btn:hover .zoom-badge,
.target-preview.zoomable:hover .zoom-badge {
  opacity: 1;
}
.app-link {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent);
  font-size: 11.5px;
  cursor: pointer;
}
.app-link:hover {
  text-decoration: underline;
}
.avatar.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  color: var(--text-2);
}
.entity-meta {
  flex: 1;
  min-width: 0;
}
.inline-name {
  width: 100%;
  border: none;
  background: transparent;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-1);
  padding: 0;
}
.entity-sub {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11.5px;
  color: var(--text-3);
  margin-top: 2px;
}
.switch-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  color: var(--text-2);
}
.icon-del {
  border: none;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  padding: 4px;
}
.icon-del:hover { color: #ef4444; }
.field-input, .field-textarea, .mini-select {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 12px;
}
.merge-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-3);
}
.target-box {
  display: flex;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--border);
}
.target-preview {
  position: relative;
  width: 72px;
  height: 92px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--bg-2);
  flex-shrink: 0;
}
.target-preview.zoomable {
  cursor: zoom-in;
}
.target-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.target-empty {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: 10.5px;
  color: var(--text-3);
  padding: 4px;
}
.target-controls {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.target-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.mini-btn {
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 11px;
  padding: 3px 7px;
  border-radius: 5px;
  cursor: pointer;
}
.mini-btn:hover { border-color: var(--accent); }
.sub-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.block-title-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}
.block-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-1);
}
.char-swap-select {
  font-weight: 600;
  flex: 1;
}
.time-chip {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.binding-card {
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.binding-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12.5px;
}
.add-bind-row {
  display: flex;
  gap: 6px;
}
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.52);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 80;
}
.modal-box {
  width: 560px;
  max-width: 94vw;
  max-height: 80vh;
  overflow-y: auto;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 18px;
}
.modal-box h3 {
  margin: 0 0 12px;
  font-size: 15px;
}
.lib-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
  gap: 10px;
}
.lib-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  cursor: pointer;
  background: var(--bg-1);
}
.lib-card:hover { border-color: var(--accent); }
.lib-img-wrap {
  position: relative;
}
.lib-img {
  width: 100%;
  aspect-ratio: 3 / 4;
  object-fit: cover;
  display: block;
}
.lib-zoom-btn {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: none;
  background: rgba(0, 0, 0, 0.65);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: zoom-in;
  opacity: 0.82;
}
.lib-zoom-btn:hover {
  opacity: 1;
  background: rgba(79, 70, 229, 0.9);
}
.lib-name {
  padding: 4px 6px 0;
  font-size: 12px;
  font-weight: 600;
}
.lib-drama {
  padding: 0 6px 6px;
  font-size: 10.5px;
  color: var(--text-3);
}
.modal-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}
</style>
