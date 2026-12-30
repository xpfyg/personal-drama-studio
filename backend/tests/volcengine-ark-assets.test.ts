import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'
import sharp from 'sharp'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-volc-ark-assets-'))
process.env.SQLITE_PATH = path.join(root, 'huobao.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'

const {
  buildSignedVolcengineArkRequest,
  saveVolcengineArkAssetConfig,
  getRedactedVolcengineArkAssetConfig,
  uploadCastAssetToArk,
  syncArkAssetStatus,
  syncAllArkAssets,
  bindArkAssetToCastAsset,
  deleteArkAssetAndFreeQuota,
  resolveActiveArkAssetUri,
  listLocalMirroredArkAssets,
  uploadLocalImageToArk,
  getArkAssetByLocalImage,
} = await import('../src/services/volcengine-ark-assets.ts')
const { normalizeVideoReferenceUrl } = await import('../src/services/generation.ts')
const { VolcEngineVideoAdapter } = await import('../src/services/adapters/volcengine-video.ts')
const { OpenAIVideoAdapter } = await import('../src/services/adapters/openai-video.ts')
const { saveUploadedCastImageBuffer, listCastAssetsAndLineups } = await import('../src/services/cast-assets.ts')
const { default: castAssetsRoutes } = await import('../src/routes/castAssets.ts')
const { db, schema } = await import('../src/db/index.ts')

test('Volcengine OpenAPI V4 HMAC-SHA256 signer matches official key derivation (no AWS4 prefix, request terminator)', () => {
  const fixedDate = new Date('2026-12-30T02:00:00.000Z')
  const ak = 'AK_TEST_123456'
  const sk = 'SK_SECRET_ABCDEF'
  const bodyObj = { Filter: { GroupType: 'AIGC' }, PageNumber: 1, PageSize: 20 }

  const signed = buildSignedVolcengineArkRequest({
    accessKeyId: ak,
    secretAccessKey: sk,
    region: 'cn-beijing',
    action: 'ListAssets',
    body: bodyObj,
    nowDate: fixedDate,
  })

  assert.equal(signed.url, 'https://ark.cn-beijing.volcengineapi.com/?Action=ListAssets&Version=2024-01-01')
  assert.equal(signed.method, 'POST')
  assert.equal(signed.headers['X-Date'], '20261230T020000Z')

  const expectedBodyHash = crypto.createHash('sha256').update(JSON.stringify(bodyObj), 'utf8').digest('hex')
  assert.equal(signed.headers['X-Content-Sha256'], expectedBodyHash)

  // Independently verify Volcengine V4 HMAC chain: hmac(SK, date) -> region -> ark -> request
  const canonicalRequest = [
    'POST',
    '/',
    'Action=ListAssets&Version=2024-01-01',
    `content-type:application/json; charset=utf-8\nhost:ark.cn-beijing.volcengineapi.com\nx-content-sha256:${expectedBodyHash}\nx-date:20261230T020000Z\n`,
    'content-type;host;x-content-sha256;x-date',
    expectedBodyHash,
  ].join('\n')
  const scope = '20261230/cn-beijing/ark/request'
  const stringToSign = [
    'HMAC-SHA256',
    '20261230T020000Z',
    scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n')
  const hmac = (k: Buffer | string, v: string) => crypto.createHmac('sha256', k).update(v, 'utf8').digest()
  const kSigning = hmac(hmac(hmac(hmac(sk, '20261230'), 'cn-beijing'), 'ark'), 'request')
  const expectedSig = hmac(kSigning, stringToSign).toString('hex')

  assert.equal(
    signed.headers.Authorization,
    `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=${expectedSig}`,
  )
})

test('Ark asset lifecycle: upload, Processing->Active gate, Seedance asset:// substitution, delete-to-free-quota, re-upload, Failed handling & bind/unbind', async () => {
  // 1. 保存火山方舟配置（确认 secret 脱敏不回传明文）
  const savedCfg = saveVolcengineArkAssetConfig({
    enabled: true,
    access_key_id: 'AK_UNIT_TEST',
    secret_access_key: 'SK_SUPER_SECRET_VALUE_999',
    region: 'cn-beijing',
    project_name: 'default',
    group_type: 'AIGC',
    quota_limit: 10,
    use_for_seedance: true,
  })
  assert.equal(savedCfg.configured, true)
  assert.equal(savedCfg.has_secret_key, true)
  assert.ok(!savedCfg.secret_key_masked.includes('SUPER_SECRET'))
  assert.equal(getRedactedVolcengineArkAssetConfig().quota_limit, 10)

  // 2. 在本地独立人物资产库创建两位角色
  const imgBuf = await sharp({
    create: { width: 256, height: 256, channels: 3, background: { r: 220, g: 190, b: 175 } },
  }).png().toBuffer()
  const img1 = await saveUploadedCastImageBuffer(imgBuf, 'emily.png')
  const img2 = await saveUploadedCastImageBuffer(imgBuf, 'nathan.png')
  const ts = new Date().toISOString()

  const emily = db.insert(schema.castAssets).values({
    sourceKey: 'test/emily.png',
    role: '女主',
    name: '艾米丽',
    enName: 'Emily',
    imagePath: img1.imagePath,
    width: img1.width,
    height: img1.height,
    sizeBytes: img1.sizeBytes,
    ext: img1.ext,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const nathan = db.insert(schema.castAssets).values({
    sourceKey: 'test/nathan.png',
    role: '男主',
    name: '内森',
    enName: 'Nathan',
    imagePath: img2.imagePath,
    width: img2.width,
    height: img2.height,
    sizeBytes: img2.sizeBytes,
    ext: img2.ext,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  // 3. 构造模拟的火山方舟云端状态机
  const remoteGroups: any[] = []
  const remoteAssets = new Map<string, any>()
  const apiCalls: Array<{ action: string; body: any }> = []
  let seq = 0

  const mockFetch = (async (urlInput: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(urlInput))
    const action = u.searchParams.get('Action') || ''
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    apiCalls.push({ action, body })

    const ok = (Result: any) =>
      new Response(JSON.stringify({ ResponseMetadata: { RequestId: 'req-test', Action: action }, Result }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })

    if (action === 'ListAssetGroups') {
      assert.equal(body.Filter?.GroupType, 'AIGC', 'ListAssetGroups must pass Filter.GroupType')
      return ok({ TotalCount: remoteGroups.length, Items: remoteGroups, PageNumber: 1, PageSize: 50 })
    }
    if (action === 'CreateAssetGroup') {
      const grp = {
        Id: `group-mock-${++seq}`,
        Name: body.Name,
        Description: body.Description || '',
        GroupType: body.GroupType,
        ProjectName: body.ProjectName || 'default',
        CreateTime: ts,
      }
      remoteGroups.push(grp)
      return ok({ Id: grp.Id })
    }
    if (action === 'CreateAsset') {
      assert.match(String(body.URL || ''), /^https:\/\//, 'CreateAsset must send public HTTPS URL')
      const id = `asset-mock-${++seq}`
      remoteAssets.set(id, {
        Id: id,
        GroupId: body.GroupId,
        Name: body.Name,
        AssetType: body.AssetType || 'Image',
        Status: 'Processing',
        URL: body.URL,
        ProjectName: body.ProjectName || 'default',
        CreateTime: ts,
      })
      return ok({ Id: id })
    }
    if (action === 'GetAsset') {
      const item = remoteAssets.get(body.Id)
      if (!item) {
        return new Response(JSON.stringify({
          ResponseMetadata: { RequestId: 'req-404', Error: { Code: 'ResourceNotFound', Message: 'Not found' } },
        }), { status: 404 })
      }
      return ok(item)
    }
    if (action === 'ListAssets') {
      const items = Array.from(remoteAssets.values())
      return ok({ TotalCount: items.length, Items: items, PageNumber: 1, PageSize: 50 })
    }
    if (action === 'DeleteAsset') {
      remoteAssets.delete(body.Id)
      return ok({})
    }
    throw new Error(`Unexpected action ${action}`)
  }) as typeof fetch

  // 4. 上传 Emily → 自动建组 + CreateAsset，初始状态为 Processing
  const uploaded = await uploadCastAssetToArk(emily.id, {
    disableAutoPoll: true,
    fetchImpl: mockFetch,
    customUrlResolver: async () => 'https://cdn.example.com/emily.png',
  })
  assert.equal(uploaded.status, 'Processing')
  assert.equal(uploaded.is_usable, false)
  assert.equal(uploaded.asset_uri, null, 'Processing asset MUST NOT expose asset:// URI')
  assert.equal(uploaded.cast_asset_id, emily.id)
  assert.equal(remoteGroups.length, 1)

  // 5. 严格门禁：Processing 状态下禁止使用 asset://
  const resProcessing = resolveActiveArkAssetUri(emily.imagePath)
  assert.equal(resProcessing.uri, null)
  assert.equal(resProcessing.matchedStatus, 'Processing')

  const fallbackImg = await normalizeVideoReferenceUrl(emily.imagePath, { useArkAssetUri: true })
  assert.ok(fallbackImg?.startsWith('data:image/png;base64,'), 'Processing asset should safely fall back to image data URL')

  await assert.rejects(
    () => normalizeVideoReferenceUrl(`asset://${uploaded.ark_asset_id}`, { useArkAssetUri: true }),
    /Active/,
    'Explicit non-Active asset:// URI must be blocked',
  )

  // 防止误操作重复消耗额度
  await assert.rejects(
    () => uploadCastAssetToArk(emily.id, {
      disableAutoPoll: true,
      fetchImpl: mockFetch,
      customUrlResolver: async () => 'https://cdn.example.com/emily.png',
    }),
    /避免重复占用额度/,
  )

  // 6. 云端审核通过 → 同步状态变为 Active
  remoteAssets.get(uploaded.ark_asset_id).Status = 'Active'
  const syncedActive = await syncArkAssetStatus(uploaded.ark_asset_id, {
    fetchImpl: mockFetch,
    disableAutoPoll: true,
  })
  assert.equal(syncedActive.status, 'Active')
  assert.equal(syncedActive.is_usable, true)
  assert.equal(syncedActive.asset_uri, `asset://${uploaded.ark_asset_id}`)

  // 验证 Active 后 Seedance 自动替换为 asset://<id>
  const resolvedActive = resolveActiveArkAssetUri(emily.imagePath)
  assert.equal(resolvedActive.uri, `asset://${uploaded.ark_asset_id}`)

  // 验证跨目录同图副本（如复刻工作室 static/remake/13/looks/copy.png）通过 SHA-256 自动命中 Active asset://
  const remakeLooksDir = path.join(root, 'static', 'remake', '13', 'looks')
  await fsp.mkdir(remakeLooksDir, { recursive: true })
  const copiedRelPath = 'static/remake/13/looks/char_copy_emily.png'
  await fsp.copyFile(path.join(root, emily.imagePath), path.join(root, copiedRelPath))
  const resolvedFromCopiedLook = resolveActiveArkAssetUri(copiedRelPath)
  assert.equal(resolvedFromCopiedLook.uri, `asset://${uploaded.ark_asset_id}`, 'Copied look sheet with identical bytes must hit Active asset:// via SHA-256')
  const normalizedCopied = await normalizeVideoReferenceUrl(copiedRelPath, { useArkAssetUri: true })
  assert.equal(normalizedCopied, `asset://${uploaded.ark_asset_id}`)

  const normalizedForSeedance = await normalizeVideoReferenceUrl(emily.imagePath, { useArkAssetUri: true })
  assert.equal(normalizedForSeedance, `asset://${uploaded.ark_asset_id}`)

  const volcAdapter = new VolcEngineVideoAdapter()
  const seedanceReq = volcAdapter.buildGenerateRequest(
    {
      id: 3,
      provider: 'volcengine',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      apiKey: 'test-key',
      model: 'doubao-seedance-2-5-260628',
    },
    {
      id: 1,
      model: 'doubao-seedance-2-5-260628',
      prompt: '@图片1 Emily smiles at the camera',
      referenceImageUrls: JSON.stringify([normalizedForSeedance]),
      duration: 5,
      aspectRatio: '9:16',
      resolution: '720p',
    },
  )
  assert.deepEqual((seedanceReq.body as any).content[1], {
    type: 'image_url',
    image_url: { url: `asset://${uploaded.ark_asset_id}` },
    role: 'reference_image',
  })

  // 验证人物资产库列表自动附带 ark_asset 状态
  const listed = await listCastAssetsAndLineups()
  const emilyCard = listed.characters.find(c => c.id === emily.id)
  assert.equal(emilyCard?.ark_asset?.status, 'Active')
  assert.equal(emilyCard?.ark_asset?.is_usable, true)
  assert.equal(listed.ark_summary.active, 1)

  // 7. 重新上传（replaceExisting=true）：先 DeleteAsset 释额，再 CreateAsset
  const reuploaded = await uploadCastAssetToArk(emily.id, {
    replaceExisting: true,
    disableAutoPoll: true,
    fetchImpl: mockFetch,
    customUrlResolver: async () => 'https://cdn.example.com/emily_v2.png',
  })
  assert.notEqual(reuploaded.ark_asset_id, uploaded.ark_asset_id)
  assert.equal(remoteAssets.has(uploaded.ark_asset_id), false, 'Old remote asset must be deleted to free quota before re-upload')
  assert.equal(reuploaded.status, 'Processing')
  assert.equal(reuploaded.is_usable, false)

  // 8. 审核失败（Failed）同步与错误信息保留
  remoteAssets.get(reuploaded.ark_asset_id).Status = 'Failed'
  remoteAssets.get(reuploaded.ark_asset_id).Error = {
    Code: 'ContentRestricted',
    Message: 'Image did not pass compliance check',
  }
  const syncedFailed = await syncArkAssetStatus(reuploaded.ark_asset_id, {
    fetchImpl: mockFetch,
    disableAutoPoll: true,
  })
  assert.equal(syncedFailed.status, 'Failed')
  assert.equal(syncedFailed.is_usable, false)
  assert.equal(syncedFailed.asset_uri, null)
  assert.equal(syncedFailed.error_code, 'ContentRestricted')
  assert.equal(resolveActiveArkAssetUri(emily.imagePath).uri, null)

  // 9. 全量同步云端已有资产 + 关联本地人物 Nathan + 解绑
  remoteAssets.set('asset-console-99', {
    Id: 'asset-console-99',
    GroupId: remoteGroups[0].Id,
    Name: 'Nathan_Console_Upload',
    AssetType: 'Image',
    Status: 'Active',
    URL: 'https://tos.example.com/nathan.png',
    ProjectName: 'default',
    CreateTime: ts,
  })
  const syncedAll = await syncAllArkAssets({ fetchImpl: mockFetch, disableAutoPoll: true })
  assert.equal(syncedAll.summary.total, 2)
  assert.equal(syncedAll.summary.active, 1)
  assert.equal(syncedAll.summary.failed, 1)

  const boundNathan = bindArkAssetToCastAsset('asset-console-99', nathan.id)
  assert.equal(boundNathan.cast_asset_id, nathan.id)
  assert.equal(boundNathan.asset_uri, 'asset://asset-console-99')
  assert.equal(resolveActiveArkAssetUri(nathan.imagePath).uri, 'asset://asset-console-99')

  const unboundNathan = bindArkAssetToCastAsset('asset-console-99', null)
  assert.equal(unboundNathan.cast_asset_id, null)
  assert.equal(resolveActiveArkAssetUri(nathan.imagePath).uri, null)

  // 10. 删除云端资产释放额度：云端删除且本地人物仍保留
  const delRes = await deleteArkAssetAndFreeQuota(reuploaded.ark_asset_id, { fetchImpl: mockFetch })
  assert.equal(delRes.deleted, true)
  assert.equal(delRes.remote_deleted, true)
  assert.equal(remoteAssets.has(reuploaded.ark_asset_id), false)
  assert.equal(listLocalMirroredArkAssets().summary.total, 1)

  // 确认本地 Emily 角色记录完好，随时可再次上传
  const app = new Hono()
  app.route('/api/v1/cast-assets', castAssetsRoutes)
  const configResp = await app.request('/api/v1/cast-assets/ark/config')
  assert.equal(configResp.status, 200)
  const configJson: any = await configResp.json()
  assert.equal(configJson.data.configured, true)
  assert.equal(configJson.data.summary.active, 1)

  // 11. 通用本地图片直传（原创短剧角色/造型卡无需先手工导入 cast_assets）
  const dramaCharRel = 'static/images/drama_char_direct.png'
  await fsp.mkdir(path.join(root, 'static', 'images'), { recursive: true })
  const dramaImgBuf = await sharp({
    create: { width: 200, height: 200, channels: 3, background: { r: 120, g: 160, b: 200 } },
  }).png().toBuffer()
  await fsp.writeFile(path.join(root, dramaCharRel), dramaImgBuf)
  const directUploaded = await uploadLocalImageToArk({
    localImagePath: dramaCharRel,
    name: '林晚_礼服造型',
    disableAutoPoll: true,
    fetchImpl: mockFetch,
    customUrlResolver: async () => 'https://cdn.example.com/drama_char_direct.png',
  })
  assert.equal(directUploaded.status, 'Processing')
  assert.equal(getArkAssetByLocalImage(dramaCharRel)?.ark_asset_id, directUploaded.ark_asset_id)

  // 12. Seedance 视频编辑模式（referenceMode='edit' + referenceVideoUrls）强制 ratio='adaptive' & duration=-1
  const openaiAdapter = new OpenAIVideoAdapter()
  const seedanceEditOpenAi = openaiAdapter.buildGenerateRequest(
    {
      id: 8,
      provider: 'openai',
      baseUrl: 'https://tokensatu.cn',
      apiKey: 'test-key',
      model: 'seedance-2-6-flash-261215',
    },
    {
      id: 99,
      model: 'seedance-2-6-flash-261215',
      prompt: 'Edit @视频1 replacing actor with @图片1',
      referenceMode: 'edit',
      referenceImageUrls: JSON.stringify(['asset://asset-console-99']),
      referenceVideoUrls: JSON.stringify(['https://cdn.example.com/seg01.mp4']),
      duration: 11,
      aspectRatio: '16:9',
      resolution: '480p',
    },
  )
  assert.equal((seedanceEditOpenAi.body as any).duration, -1)
  assert.equal((seedanceEditOpenAi.body as any).aspect_ratio, 'adaptive')
  assert.equal((seedanceEditOpenAi.body as any).metadata.duration, -1)
  assert.equal((seedanceEditOpenAi.body as any).metadata.ratio, 'adaptive')

  const seedanceEditVolc = volcAdapter.buildGenerateRequest(
    {
      id: 3,
      provider: 'volcengine',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      apiKey: 'test-key',
      model: 'doubao-seedance-2-6-flash-261215',
    },
    {
      id: 100,
      model: 'doubao-seedance-2-6-flash-261215',
      prompt: 'Edit @视频1 replacing actor with @图片1',
      referenceMode: 'edit',
      referenceImageUrls: JSON.stringify(['asset://asset-console-99']),
      referenceVideoUrls: JSON.stringify(['https://cdn.example.com/seg01.mp4']),
      duration: 11,
      aspectRatio: '16:9',
      resolution: '480p',
    },
  )
  assert.equal((seedanceEditVolc.body as any).duration, -1)
  assert.equal((seedanceEditVolc.body as any).ratio, 'adaptive')

  await fsp.rm(root, { recursive: true, force: true })
})
