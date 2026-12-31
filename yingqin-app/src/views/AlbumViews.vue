<script>
// 相册三视图：按约束不新建其他文件，用 defineComponent + setup 返回渲染函数（合法 Vue 3 写法）。
// 上传与照片网格是独立 SFC（UploadBox.vue / PhotoGrid.vue），图片统一走 SafeImg，无随机图床兜底。
import { ref, computed, h, defineComponent, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import SafeImg from '../components/SafeImg.vue'
import UploadBox from '../components/UploadBox.vue'
import PhotoGrid from '../components/PhotoGrid.vue'
import { useStore } from '../store.js'

const VISIBILITIES = ['全家可见', '仅管理员', '仅自己']
const belongs = (p, id) => p.album === String(id) || p.albumIds?.includes(String(id))
function mediaStatus(store) {
  if (store.mode !== 'real') return null
  return h('div', { class: 'card', style: 'margin:12px 0' }, [
    h('p', { class: 'sub' }, store.mediaLoading ? '正在读取家庭相册…' :
      store.mediaError ? '读取失败：' + store.mediaError :
      '真实共享相册 · 已读取 ' + store.albums.length + '/' + store.albumTotal + ' 个相册，' + store.photos.length + '/' + store.photoTotal + ' 张照片'),
    h('div', { class: 'row', style: 'flex-wrap:wrap' }, [
      h('button', { class: 'btn ghost', disabled: store.mediaLoading, onClick: () => store.refreshMedia() }, '刷新相册'),
      store.mediaHasMore ? h('button', { class: 'btn ghost', disabled: store.mediaLoading, onClick: () => store.refreshMedia({more:true}) }, '加载更多') : null
    ])
  ])
}

function isVideo(p) {
  return p.kind === 'video' || p.mediaType === 'video' || p.type === 'video'
    || (typeof p.mime === 'string' && p.mime.startsWith('video/'))
}

function matchPhoto(store, p, q) {
  if (!q) return true
  const names = (p.members || []).map((id) => store.member(id)?.name || '').join(' ')
  const albumName = store.album(p.album)?.name || ''
  return `${p.title} ${p.place} ${p.date} ${p.desc || ''} ${names} ${albumName}`
    .toLowerCase().includes(q.toLowerCase())
}

// 删除相册：mode='keep' 照片保留到全部照片；mode='trash' 照片一并进回收站。
function confirmRealAlbumDelete(store, album, onDone) {
  const scope = store.draftScope, version = album.version, id = album.id
  if(store.user.familyRole !== 'owner') return
  store.ask({title:`删除相册「${album.name}」？`,body:'相册将移入回收站。原图不会被删除，其他相册中的关联不受影响。仅存在于此相册的照片将在恢复相册后重新显示。',ok:'移入回收站',onOk:async()=>{
    if(store.draftScope!==scope) return
    if(await store.deleteAlbum(id,version)) {
      if(store.draftScope!==scope)return
      store.say('相册已移入回收站')
      onDone?.()
    }
  }})
}
function performDeleteAlbum(store, album, mode) {
  const photos = store.photos.filter((p) => p.album === album.id)
  if (mode === 'trash') photos.forEach((p) => store.deletePhoto(p.id))
  else photos.forEach((p) => { p.album = '' })
  store.albums = store.albums.filter((a) => a.id !== album.id)
  store.save()
  store.say(mode === 'trash'
    ? `相册「${album.name}」已删除，${photos.length} 张照片已移入回收站`
    : `相册「${album.name}」已删除，${photos.length} 张照片已保留到全部照片`)
}

// 相册编辑/删除表单（新建与编辑共用字段渲染）
function albumFormFields(form, real = false) {
  return [
    h('label', { class: 'f' }, [h('span', '相册名称'),
      h('input', { class: 'input', value: form.value.name, placeholder: '例如：小满的成长', onInput: (e) => { form.value.name = e.target.value } })]),
    h('label', { class: 'f' }, [h('span', '简介'),
      h('input', { class: 'input', value: form.value.desc, placeholder: '这个相册装着什么', onInput: (e) => { form.value.desc = e.target.value } })]),
    h('label', { class: 'f' }, [h('span', '可见范围'),
      real ? h('span', {class:'sub'}, '全家可见（真实共享相册）') :
      h('select', { class: 'input', value: form.value.visibility, onChange: (e) => { form.value.visibility = e.target.value } },
        VISIBILITIES.map((v) => h('option', { key: v, value: v }, v)))]),
  ]
}

function deleteConfirmCard(album, photoCount, mode, onMode, onCancel, onConfirm) {
  return h('div', { class: 'card', style: 'margin:14px 0;border:1px solid var(--danger)' }, [
    h('h3', `删除相册「${album.name}」？`),
    h('p', { class: 'sub' }, `相册里有 ${photoCount} 张照片。删除相册前请选择照片去向：`),
    h('label', { style: 'display:flex;gap:8px;align-items:center;padding:5px 0;cursor:pointer' }, [
      h('input', { type: 'radio', name: 'del-mode-' + album.id, checked: mode === 'keep', onChange: () => onMode('keep') }),
      '照片保留到「全部照片」（只删相册，照片不删）']),
    h('label', { style: 'display:flex;gap:8px;align-items:center;padding:5px 0;cursor:pointer' }, [
      h('input', { type: 'radio', name: 'del-mode-' + album.id, checked: mode === 'trash', onChange: () => onMode('trash') }),
      '照片一并移入回收站（可在回收站恢复）']),
    h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:14px' }, [
      h('button', { class: 'btn ghost', onClick: onCancel }, '取消'),
      h('button', { class: 'btn danger', onClick: onConfirm }, '确认删除相册')]),
  ])
}

export const AlbumsView = defineComponent({
  name: 'AlbumsView',
  setup() {
    const store = useStore()
    const router = useRouter()
    const q = ref('')
    const cat = ref('全部')
    const real = store.mode === 'real'
    const saving = ref(false)
    const editVersion = ref(null)
    onMounted(() => { if (real && !store.mediaPage && !store.mediaLoading) store.refreshMedia() })
    const showNew = ref(false)
    const form = ref({ name: '', desc: '', visibility: '全家可见' })
    const editingId = ref('')
    const editForm = ref({ name: '', desc: '', visibility: '全家可见' })
    const deletingId = ref('')
    const deleteMode = ref('keep')

    const cats = ['全部', '共享相册', '仅管理员', '个人收藏', '最近上传', '人物', '时间', '地点', 'AI 智能分类']
    function pickCat(c) {
      cat.value = c
      if (c === '个人收藏') router.push('/favorites')
      else if (['最近上传', '人物', '时间', '地点', 'AI 智能分类'].includes(c)) {
        router.push('/photos?cat=' + encodeURIComponent(c))
      }
    }
    const albums = computed(() => store.albums.filter((a) => {
      if (cat.value === '共享相册' && a.visibility !== '全家可见') return false
      if (cat.value === '仅管理员' && a.visibility !== '仅管理员') return false
      if (q.value && !`${a.name} ${a.desc || ''}`.toLowerCase().includes(q.value.toLowerCase())) return false
      return true
    }))
    async function create() {
      if (saving.value) return
      if (!form.value.name.trim()) return store.say('请填写相册名称')
      saving.value = true
      try {
        const a = await store.addAlbum(form.value.name.trim(), form.value.desc.trim())
        if (!a) return
        if (!real) { a.visibility = form.value.visibility; store.save() }
        showNew.value = false
        form.value = { name: '', desc: '', visibility: '全家可见' }
        if (real) store.say('共享相册已创建')
        router.push('/albums/' + a.id)
      } finally { saving.value = false }
    }
    function startEdit(a) {
      editingId.value = a.id
      editVersion.value = a.version
      deletingId.value = ''
      editForm.value = { name: a.name, desc: a.desc || '', visibility: a.visibility || '全家可见' }
    }
    async function saveEdit(a) {
      if (saving.value) return
      if (!editForm.value.name.trim()) return store.say('请填写相册名称')
      saving.value = true
      try {
        if (real) {
          if (!await store.updateAlbum(a.id, {name:editForm.value.name.trim(),description:editForm.value.desc.trim(),baseVersion:editVersion.value})) return
        } else {
          a.name = editForm.value.name.trim()
          a.desc = editForm.value.desc.trim()
          a.visibility = editForm.value.visibility
          store.save()
        }
        editingId.value = ''
        store.say('相册已更新')
      } finally { saving.value = false }
    }

    return () => h('div', null, [
      h('div', { class: 'between' }, [
        h('div', null, [h('h1', '家庭相册'), h('p', { class: 'sub' }, '全家人的照片，都在这里。')]),
        h('button', { class: 'btn', onClick: () => { showNew.value = !showNew.value } }, '新建相册')]),
      mediaStatus(store),
      h('input', {
        class: 'input', placeholder: '搜索相册名称 / 简介', value: q.value,
        style: 'max-width:420px;margin:14px 0',
        onInput: (e) => { q.value = e.target.value },
      }),
      h('div', null, cats.map((c) => h('button', {
        key: c, class: 'chip' + (cat.value === c ? ' on' : ''), onClick: () => pickCat(c),
      }, c))),
      showNew.value ? h('div', { class: 'card', style: 'margin-bottom:18px' }, [
        h('h3', '新建相册'),
        ...albumFormFields(form, real),
        h('div', { class: 'row' }, [
          h('button', { class: 'btn', disabled: saving.value, onClick: create }, '创建相册'),
          h('button', { class: 'btn ghost', onClick: () => { showNew.value = false } }, '取消')])]) : null,
      albums.value.length
        ? h('div', { class: 'grid g3' }, albums.value.map((a) => {
            const count = real ? a.itemCount : store.photos.filter((p) => belongs(p, a.id)).length
            const cover = store.photo(a.cover)
            return h('div', { key: a.id }, [
              h('div', { class: 'photo albumcard', onClick: () => router.push('/albums/' + a.id) }, [
                h(SafeImg, { src: isVideo(cover || {}) ? '' : a.coverSrc || cover?.src || '', alt: a.name }),
                h('div', { class: 'cap' }, [a.name, h('br'), h('small', `${count} 张 · ${a.visibility}`)])]),
              h('p', { class: 'sub' }, a.desc || ''),
              h('div', { class: 'row' }, [
                h('button', { class: 'btn ghost', style: 'padding:7px 14px', onClick: () => startEdit(a) }, '编辑'),
                h('button', {
                  class: 'btn ghost', style: 'padding:7px 14px;color:var(--danger)', disabled: real && store.user.familyRole !== 'owner', title: real ? '仅家庭拥有者可删除共享相册' : '',
                  onClick: () => { if(real) return confirmRealAlbumDelete(store,a); deletingId.value = a.id; editingId.value = ''; deleteMode.value = 'keep' },
                }, '删除相册')]),
              editingId.value === a.id ? h('div', { class: 'card', style: 'margin-top:12px' }, [
                h('h3', '编辑相册'),
                ...albumFormFields(editForm, real),
                h('div', { class: 'row' }, [
                  h('button', { class: 'btn', disabled: saving.value, onClick: () => saveEdit(a) }, '保存'),
                  h('button', { class: 'btn ghost', onClick: () => { editingId.value = '' } }, '取消')])]) : null,
              deletingId.value === a.id
                ? deleteConfirmCard(a, count, deleteMode.value,
                    (m) => { deleteMode.value = m },
                    () => { deletingId.value = '' },
                    () => { performDeleteAlbum(store, a, deleteMode.value); deletingId.value = '' })
                : null])
          }))
        : h('div', { class: 'empty' }, q.value ? '没有找到符合的相册，换个关键词试试。' : '这个分类下还没有相册。'),
    ])
  },
})

export const AlbumDetailView = defineComponent({
  name: 'AlbumDetailView',
  setup() {
    const store = useStore()
    const route = useRoute()
    const router = useRouter()
    const q = ref('')
    const real = store.mode === 'real'
    const saving = ref(false)
    const editVersion = ref(null)
    onMounted(() => { if (real && !store.mediaPage && !store.mediaLoading) store.refreshMedia() })
    const editing = ref(false)
    const deleting = ref(false)
    const deleteMode = ref('keep')
    const form = ref({ name: '', desc: '', visibility: '全家可见' })
    const album = computed(() => store.album(route.params.id))
    const photos = computed(() =>
      store.photos.filter((p) => belongs(p, route.params.id) && matchPhoto(store, p, q.value)))

    function startEdit() {
      editVersion.value = album.value.version
      form.value = { name: album.value.name, desc: album.value.desc || '', visibility: album.value.visibility || '全家可见' }
      editing.value = true
      deleting.value = false
    }
    async function saveEdit() {
      if (saving.value) return
      if (!form.value.name.trim()) return store.say('请填写相册名称')
      saving.value = true
      try {
        if (real) {
          if (!await store.updateAlbum(album.value.id, {name:form.value.name.trim(),description:form.value.desc.trim(),baseVersion:editVersion.value})) return
        } else {
          album.value.name = form.value.name.trim()
          album.value.desc = form.value.desc.trim()
          album.value.visibility = form.value.visibility
          store.save()
        }
        editing.value = false
        store.say('相册已更新')
      } finally { saving.value = false }
    }

    return () => album.value ? h('div', null, [
      h('button', { class: 'btn ghost', onClick: () => router.push('/albums') }, '← 全部相册'),
      mediaStatus(store),
      h('div', { class: 'between', style: 'margin-top:14px;flex-wrap:wrap' }, [
        h('div', null, [
          h('h1', album.value.name),
          h('p', { class: 'sub' }, `${album.value.desc || ''} · ${album.value.visibility} · ${real ? album.value.itemCount : store.photos.filter((p) => belongs(p, album.value.id)).length} 张`)]),
        h('div', { class: 'row' }, [
          h('button', { class: 'btn ghost', onClick: startEdit }, '编辑相册'),
          h('button', {
            class: 'btn ghost', style: 'color:var(--danger)', disabled: real && store.user.familyRole !== 'owner', title: real ? '仅家庭拥有者可删除共享相册' : '',
            onClick: () => { if(real) return confirmRealAlbumDelete(store,album.value,()=>router.push('/albums')); deleting.value = true; editing.value = false; deleteMode.value = 'keep' },
          }, '删除相册')])]),
      editing.value ? h('div', { class: 'card', style: 'margin:14px 0' }, [
        h('h3', '编辑相册（名称 / 简介 / 可见范围）'),
        ...albumFormFields(form, real),
        h('div', { class: 'row' }, [
          h('button', { class: 'btn', disabled: saving.value, onClick: saveEdit }, '保存'),
          h('button', { class: 'btn ghost', onClick: () => { editing.value = false } }, '取消')])]) : null,
      deleting.value
        ? deleteConfirmCard(album.value,
            store.photos.filter((p) => p.album === album.value.id).length,
            deleteMode.value,
            (m) => { deleteMode.value = m },
            () => { deleting.value = false },
            () => { performDeleteAlbum(store, album.value, deleteMode.value); router.push('/albums') })
        : null,
      h(UploadBox, { albumId: album.value.id }),
      h('div', { class: 'between', style: 'flex-wrap:wrap' }, [
        h('h2', '照片'),
        h('input', {
          class: 'input', placeholder: '在本相册内搜索标题 / 地点 / 人物', value: q.value,
          style: 'max-width:360px', onInput: (e) => { q.value = e.target.value },
        })]),
      h(PhotoGrid, { photos: photos.value }),
    ]) : h('div', null, [
      mediaStatus(store),
      h('div', { class: 'empty' }, real && (store.mediaLoading || store.mediaHasMore || store.mediaError) ? '相册尚未读取，请刷新或加载更多。' : '相册不存在，可能已被删除。'),
      h('button', { class: 'btn ghost', onClick: () => router.push('/albums') }, '← 回到全部相册')])
  },
})

// 按字段真实分组：人物 / 时间 / 地点 / AI 智能分类（本地字段规则模拟，非真实 AI 识别）
function groupPhotos(store, photos, cat) {
  const groups = new Map()
  const push = (label, p) => {
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label).push(p)
  }
  if (cat === '人物') {
    for (const p of photos) {
      const names = (p.members || []).map((id) => store.member(id)?.name).filter(Boolean)
      if (!names.length) push('未关联人物', p)
      else names.forEach((n) => push(n, p))
    }
  } else if (cat === '时间') {
    for (const p of [...photos].sort((a, b) => (b.date || '').localeCompare(a.date || ''))) {
      const m = /^(\d{4})-(\d{2})/.exec(p.date || '')
      push(m ? `${m[1]} 年 ${Number(m[2])} 月` : '未标注日期', p)
    }
  } else if (cat === '地点') {
    for (const p of photos) push(p.place || '未标注地点', p)
  } else if (cat === 'AI 智能分类') {
    for (const p of photos) {
      const year = Number((p.date || '').slice(0, 4)) || 9999
      if (isVideo(p)) push('家庭视频', p)
      else if (year < 2010) push('老照片', p)
      else if ((p.members || []).length >= 3) push('全家合影', p)
      else if ((p.members || []).length >= 1) push('家人日常', p)
      else push('风景与地点', p)
      if (p.fav) push('收藏精选', p)
    }
  }
  return [...groups.entries()].map(([label, list]) => ({ label, photos: list }))
}

export const PhotosView = defineComponent({
  name: 'PhotosView',
  setup() {
    const store = useStore()
    const route = useRoute()
    const router = useRouter()
    const q = ref('')
    const real = store.mode === 'real'
    onMounted(() => { if (real && !store.mediaPage && !store.mediaLoading) store.refreshMedia() })
    const cats = ['全部照片', '人物', '时间', '地点', 'AI 智能分类', '最近上传', '个人收藏']
    const cat = computed(() => {
      const c = String(route.query.cat || '全部照片')
      return cats.includes(c) ? c : '全部照片'
    })
    function pickCat(c) {
      if(real && c==='个人收藏')return router.push('/favorites')
      router.replace({ path: '/photos', query: c === '全部照片' ? {} : { cat: c } })
    }
    const filtered = computed(() => {
      let list = store.photos.filter((p) => matchPhoto(store, p, q.value))
      if (cat.value === '个人收藏') list = list.filter((p) => p.fav)
      if (cat.value === '最近上传') list = [...list].sort((a, b) => ((real?b.addedAt:b.date) || '').localeCompare((real?a.addedAt:a.date) || ''))
      return list
    })
    const grouped = computed(() =>
      ['人物', '时间', '地点', 'AI 智能分类'].includes(cat.value)
        ? groupPhotos(store, filtered.value, cat.value)
        : null)
    const hint = computed(() => {
      if (cat.value === 'AI 智能分类') return '按人物数量、地点、日期、收藏等已有字段在本地自动分组（规则模拟，非真实 AI 识别）。'
      if (cat.value === '人物') return '按照片关联的家人分组，一张照片可出现在多位家人名下。'
      if (cat.value === '时间') return '按拍摄年月分组，新的在前。'
      if (cat.value === '地点') return '按拍摄地点分组。'
      if (cat.value === '最近上传') return '按日期从新到旧排列。'
      if (cat.value === '个人收藏') return '你收藏过的照片与视频。'
      return real?'单击查看大图，左右键或滑动切换，ESC 退出。搜索仅针对已读取的照片。':'单击查看大图，左右键或滑动切换，ESC 退出；长按或右键进入批量选择。'
    })

    return () => h('div', null, [
      h('h1', cat.value),
      h('p', { class: 'sub' }, real && cat.value === '个人收藏' ? '已加载照片中的收藏；完整收藏请进入个人收藏。' : hint.value),
      real&&cat.value==='个人收藏'?h('button',{class:'btn ghost',onClick:()=>router.push('/favorites')},'查看完整个人收藏'):null,
      mediaStatus(store),
      h('div', { style: 'margin:14px 0 4px' }, cats.map((c) => h('button', {
        key: c, class: 'chip' + (cat.value === c ? ' on' : ''), onClick: () => pickCat(c),
      }, c))),
      h('input', {
        class: 'input', placeholder: '搜索标题 / 地点 / 日期 / 人物 / 相册', value: q.value,
        style: 'max-width:420px;margin:10px 0 16px',
        onInput: (e) => { q.value = e.target.value },
      }),
      h(UploadBox, {}),
      grouped.value
        ? (grouped.value.length
            ? grouped.value.map((g) => h('section', { key: g.label }, [
                h('h2', `${g.label}（${g.photos.length}）`),
                h(PhotoGrid, { photos: g.photos })]))
            : h('div', { class: 'empty' }, '没有符合的照片，换个关键词或上传一张吧。'))
        : [h('h2', `照片（${filtered.value.length}）`), h(PhotoGrid, { photos: filtered.value })],
    ])
  },
})
</script>
