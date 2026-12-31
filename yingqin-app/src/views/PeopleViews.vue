<template>
  <!-- ================= 我的家人 ================= -->
  <div v-if="view === 'members'">
    <div class="between wrap-gap">
      <div>
        <h1>我的家人</h1>
        <p class="sub">{{ store.family.name }} · {{ store.members.length }} 位家人
          （账户成员 {{ countByKind('account') }} · 图谱人物 {{ countByKind('relative') }} · 已故 {{ countByKind('deceased') }} · 待关联 {{ countByKind('unlinked') }}）</p>
      </div>
      <div class="row">
        <button class="btn ghost" @click="invite">邀请家人</button>
        <button class="btn" @click="showAdd = !showAdd">{{ showAdd ? '收起' : '添加成员' }}</button>
      </div>
    </div>

    <form v-if="showAdd" class="card form-card" @submit.prevent="submitAddMember">
      <h3>添加家庭成员</h3>
      <p class="muted">新成员先作为图谱人物加入；有账号的家人可通过邀请码加入后成为账户成员。关系可在家族图谱里建立。</p>
      <div class="form-grid">
        <label class="f"><span>姓名 *</span><input class="input" v-model.trim="memberForm.name" placeholder="例如：陈小雨" /></label>
        <label class="f"><span>家庭称谓</span><input class="input" v-model.trim="memberForm.relation" placeholder="例如：姑姑" /></label>
        <label class="f"><span>出生日期</span><input class="input" type="date" v-model="memberForm.birth" /></label>
        <label class="f"><span>辈分（0=曾祖辈，1=祖辈，2=父母辈，3=我们这一代，4=子女辈）</span>
          <input class="input" type="number" step="1" v-model.number="memberForm.gen" /></label>
        <label class="f"><span>角色</span>
          <select class="input" v-model="memberForm.role"><option v-for="r in ROLE_OPTIONS" :key="r" :value="r">{{ r }}</option></select></label>
        <label class="f"><span>类型</span>
          <select class="input" v-model="memberForm.kind">
            <option v-for="o in KIND_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select></label>
      </div>
      <label class="f"><span>简介</span><textarea class="input" rows="3" v-model="memberForm.bio" placeholder="写一句 TA 的故事……" /></label>
      <div class="row"><button class="btn" type="submit">保存成员</button>
        <button class="btn ghost" type="button" @click="showAdd = false">取消</button></div>
    </form>

    <div class="card kinship-bar">
      <div class="row wrap-gap">
        <template v-if="store.mode==='demo'">
          <label class="kinship-field"><span>当前视角</span>
            <select class="input" :value="store.viewerId" @change="store.setViewer($event.target.value)">
              <option v-for="m in viewerOptions" :key="m.id" :value="m.id">{{ m.name }}</option>
            </select></label>
        </template>
        <template v-else>
          <div class="kinship-field"><span>当前身份（服务端已确认）</span>
            <div class="row wrap-gap">
              <span class="badge account">{{ store.viewer ? store.viewer.name : '尚未确认人物身份' }}</span>
              <button v-if="!store.viewer" class="btn soft" :disabled="linkBusy" @click="confirmMyLink">{{ linkBusy ? '确认中…' : '确认我的人物身份' }}</button>
              <button v-else class="btn ghost" :disabled="linkBusy" @click="unlinkMyIdentity">解除关联</button>
            </div>
          </div>
        </template>
        <div class="kinship-field"><span>称谓方式</span>
          <div class="row">
            <button class="chip" :class="{ on: store.kinshipMode === 'system' }" @click="store.setKinshipMode('system')">系统称谓</button>
            <button class="chip" :class="{ on: store.kinshipMode === 'custom' }" @click="store.setKinshipMode('custom')">自定义称呼</button>
          </div></div>
      </div>
      <p v-if="store.mode==='demo'" class="muted">称谓会随视角变化：以{{ store.viewer?.name || '我' }}的视角看家人。自定义称呼只影响当前视角，可在成员详情里修改。</p>
      <p v-else class="muted">真实模式以当前认证账户的服务端已确认身份计算称谓，不能模拟其他成员视角；自定义称呼只影响当前账户。</p>
      <div v-if="store.mode==='real' && !store.viewer" class="row wrap-gap" style="margin-top:10px">
        <label class="kinship-field"><span>选择代表你的人物档案</span>
          <select class="input" v-model="linkCandidate">
            <option value="" disabled>请选择一位家庭人物</option>
            <option v-for="m in linkCandidates" :key="m.id" :value="m.id">{{ m.name }}{{ m.kind==='deceased'?'（已故，不可认领）':'' }}</option>
          </select></label>
        <button class="btn" :disabled="!linkCandidate || linkBusy" @click="confirmMyLink">{{ linkBusy ? '确认中…' : '确认为我的身份' }}</button>
        <p v-if="store.pendingLink" class="muted">检测到迁移待确认关联：{{ store.member('p'+store.pendingLink.personId)?.name || '待确认人物' }}，需本人确认后才生效。</p>
      </div>
    </div>

    <div class="row wrap-gap toolbar">
      <input class="input search-input" v-model.trim="memberQuery" placeholder="搜索姓名或称谓" />
      <button v-for="f in KIND_FILTERS" :key="f.value" class="chip" :class="{ on: kindFilter === f.value }"
        @click="kindFilter = f.value">{{ f.label }}</button>
    </div>

    <div v-if="filteredMembers.length" class="grid g3">
      <button v-for="m in filteredMembers" :key="m.id" class="card member-card" @click="router.push('/members/' + m.id)">
        <div class="row">
          <span class="avatar" :class="{ deceased: m.kind === 'deceased' }"><SafeImg v-if="m.avatar" :src="m.avatar" :alt="m.name" class="avatar-img" /><template v-else>{{ initial(m) }}</template></span>
          <div class="grow">
            <h3>{{ m.name }}</h3>
            <p class="sub">{{ store.kinshipSub(m) }} · {{ genLabel(m.gen) }}</p>
          </div>
        </div>
        <div class="badges">
          <span class="badge" :class="kindClass(m)">{{ kindLabel(m) }}</span>
          <span v-if="m.role === '管理员'" class="badge admin">管理员</span>
          <span v-if="m.kind === 'relative' && m.role === '未加入'" class="badge plain">未加入</span>
        </div>
        <p class="muted bio-line">{{ m.bio || '还没有简介，点进来补充。' }}</p>
      </button>
    </div>
    <div v-else class="empty">没有符合条件的家人。</div>
  </div>

  <!-- ================= 成员详情 ================= -->
  <div v-else-if="view === 'detail'">
    <button class="btn ghost" @click="router.push('/members')">← 我的家人</button>
    <template v-if="detailMember">
      <div class="card detail-head">
        <div class="row">
          <span class="avatar big" :class="{ deceased: detailMember.kind === 'deceased' }"><SafeImg v-if="detailMember.avatar" :src="detailMember.avatar" :alt="detailMember.name" class="avatar-img" /><template v-else>{{ initial(detailMember) }}</template></span>
          <div class="grow">
            <h1>{{ detailMember.name }}</h1>
            <p class="sub">{{ store.kinshipSub(detailMember) }} · {{ genLabel(detailMember.gen) }}
              <template v-if="detailMember.birth"> · 生于 {{ detailMember.birth }}</template></p>
            <form v-if="store.kinshipMode === 'custom' && detailMember.id !== store.viewerId" class="custom-name" @submit.prevent="saveCustomName">
              <label class="f"><span>我对 TA 的称呼（仅当前视角）</span>
                <input class="input" v-model.trim="customName" :placeholder="'系统称谓：' + store.kinship(detailMember.id)" /></label>
              <div class="row"><button class="btn soft" type="submit">保存称呼</button>
                <button class="btn ghost" type="button" @click="clearCustomName">恢复系统称谓</button></div>
            </form>
            <div class="badges">
              <span class="badge" :class="kindClass(detailMember)">{{ kindLabel(detailMember) }}</span>
              <span v-if="detailMember.role === '管理员'" class="badge admin">管理员</span>
              <span v-if="detailMember.kind === 'relative' && detailMember.role === '未加入'" class="badge plain">未加入</span>
            </div>
            <p v-if="detailMember.bio">{{ detailMember.bio }}</p>
            <p v-else class="muted">还没有简介。</p>
          </div>
        </div>
        <div class="row wrap-gap actions">
          <button class="btn" @click="router.push('/ai/interview?member=' + detailMember.id)">邀请讲述故事（AI 采访）</button>
          <button class="btn ghost" @click="router.push('/graph?member=' + detailMember.id)">查看关系</button>
          <button class="btn ghost" @click="editing ? (editing = false) : openEdit()">{{ editing ? '收起编辑' : '编辑资料' }}</button>
        </div>

        <form v-if="editing" class="edit-form" @submit.prevent="saveEdit">
          <h3>编辑成员资料</h3>
          <div class="form-grid">
            <label class="f"><span>姓名 *</span><input class="input" v-model.trim="editForm.name" /></label>
            <label class="f"><span>家庭称谓</span><input class="input" v-model.trim="editForm.relation" placeholder="例如：姑姑" /></label>
            <label class="f"><span>出生日期</span><input class="input" type="date" v-model="editForm.birth" /></label>
            <label class="f"><span>辈分（0=曾祖辈，1=祖辈，2=父母辈，3=我们这一代，4=子女辈）</span>
              <input class="input" type="number" step="1" v-model.number="editForm.gen" /></label>
            <label class="f"><span>角色</span>
              <select class="input" v-model="editForm.role"><option v-for="r in ROLE_OPTIONS" :key="r" :value="r">{{ r }}</option></select></label>
            <label class="f"><span>类型</span>
              <select class="input" v-model="editForm.kind">
                <option v-for="o in KIND_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select></label>
          </div>
          <label class="f"><span>简介</span><textarea class="input" rows="4" v-model="editForm.bio" /></label>
          <p class="muted">保存只写入你填写的内容，不会自动追加文字。配偶/父母等关系请在家族图谱的「编辑关系」里调整。</p>
          <div class="row"><button class="btn" type="submit">保存资料</button>
            <button class="btn ghost" type="button" @click="editing = false">取消</button></div>
        </form>
      </div>

      <div class="card rel-summary">
        <h3>家庭关系</h3>
        <p v-if="!hasRelSummary(detailMember)" class="muted">还没有记录关系，去
          <button class="link-btn" @click="router.push('/graph?member=' + detailMember.id)">家族图谱</button> 建立。</p>
        <div v-else class="rel-lines">
          <p v-if="relationsOf(detailMember).spouse">配偶：
            <button class="link-btn" @click="router.push('/members/' + relationsOf(detailMember).spouse.id)">{{ relationsOf(detailMember).spouse.name }}</button></p>
          <p v-if="relationsOf(detailMember).parents.length">父母：
            <template v-for="(p, i) in relationsOf(detailMember).parents" :key="p.id">
              <button class="link-btn" @click="router.push('/members/' + p.id)">{{ p.name }}</button><span v-if="i < relationsOf(detailMember).parents.length - 1">、</span>
            </template></p>
          <p v-if="relationsOf(detailMember).children.length">子女：
            <template v-for="(p, i) in relationsOf(detailMember).children" :key="p.id">
              <button class="link-btn" @click="router.push('/members/' + p.id)">{{ p.name }}</button><span v-if="i < relationsOf(detailMember).children.length - 1">、</span>
            </template></p>
          <p v-if="relationsOf(detailMember).siblings.length">兄弟姐妹：
            <template v-for="(p, i) in relationsOf(detailMember).siblings" :key="p.id">
              <button class="link-btn" @click="router.push('/members/' + p.id)">{{ p.name }}</button><span v-if="i < relationsOf(detailMember).siblings.length - 1">、</span>
            </template></p>
        </div>
      </div>

      <h2>相关照片</h2>
      <div v-if="detailPhotos.length" class="grid g4">
        <div v-for="p in detailPhotos" :key="p.id" class="photo" @click="router.push('/photos')">
          <SafeImg :src="p.src" :alt="p.title" />
          <div class="cap">{{ p.title }}</div>
        </div>
      </div>
      <p v-else class="sub">还没有关联照片。</p>

      <h2>相关故事</h2>
      <div v-if="detailStories.length" class="card list-card">
        <button v-for="s in detailStories" :key="s.id" class="listitem" @click="router.push('/stories/' + s.id)">
          <Icon name="book" /><span class="grow">{{ s.title }}</span><span class="muted">{{ s.date }}</span>
        </button>
      </div>
      <p v-else class="sub">还没有故事，邀请 TA 讲一个吧。</p>

      <h2>采访记录</h2>
      <div v-if="detailInterviews.length" class="card list-card">
        <button v-for="i in detailInterviews" :key="i.id" class="listitem"
          @click="router.push('/ai/interview?member=' + detailMember.id)">
          <Icon name="mic" />
          <span class="grow">{{ i.topic }}<span v-if="i.summary" class="muted block">{{ i.summary }}</span></span>
          <span class="muted">{{ i.date }} · {{ i.status }}</span>
        </button>
      </div>
      <p v-else class="sub">还没有采访记录。</p>

      <h2>时间轴</h2>
      <div v-if="detailTimeline.length" class="card list-card">
        <div v-for="(t, i) in detailTimeline" :key="i" class="listitem">
          <Icon :name="t.icon" /><span class="muted date-col">{{ t.date || '日期未记录' }}</span><span>{{ t.text }}</span>
        </div>
      </div>
      <p v-else class="sub">还没有可记录的时间点。</p>
    </template>
    <div v-else class="empty">成员不存在，<button class="link-btn" @click="router.push('/members')">回到我的家人</button></div>
  </div>

  <!-- ================= 家族图谱 ================= -->
  <div v-else>
    <div class="between wrap-gap">
      <div>
        <h1>家族图谱</h1>
        <p class="sub">分代排列，夫妻相邻；拖动画布平移，滚轮缩放，点人物查看详情。</p>
      </div>
      <div class="row">
        <button class="chip" :class="{ on: mode === 'graph' }" @click="mode = 'graph'">关系图</button>
        <button class="chip" :class="{ on: mode === 'tree' }" @click="mode = 'tree'">家谱树</button>
      </div>
    </div>

    <div class="row wrap-gap toolbar">
      <div class="search-box">
        <input class="input search-input" v-model.trim="searchQ" placeholder="搜索人物定位" @keyup.enter="locateSearch" />
        <div v-if="searchQ && searchResults.length" class="search-results card">
          <button v-for="m in searchResults" :key="m.id" class="listitem" @click="locateMember(m)">
            <span class="avatar small"><SafeImg v-if="m.avatar" :src="m.avatar" :alt="m.name" class="avatar-img" /><template v-else>{{ initial(m) }}</template></span>
            <span class="grow">{{ m.name }} <span class="muted">{{ store.kinship(m.id) }} · {{ kindLabel(m) }}</span></span>
          </button>
        </div>
        <div v-else-if="searchQ" class="search-results card"><p class="muted pad">没有找到「{{ searchQ }}」。</p></div>
      </div>
      <button class="btn ghost" @click="locateSearch">定位</button>
      <button v-if="mode === 'graph'" class="btn ghost" @click="fitView">适应屏幕</button>
    </div>

    <div class="home-grid graph-layout">
      <!-- 画布 / 家谱树 -->
      <div v-if="mode === 'graph'" ref="svgWrap" class="graph-wrap graph-canvas">
        <svg class="graph-svg" @wheel.prevent="onWheel" @pointerdown="onPointerDown"
          @pointermove="onPointerMove" @pointerup="onPointerUp" @pointercancel="onPointerUp"
          @lostpointercapture="onPointerUp" @dragstart.prevent>
          <defs>
            <pattern id="yq-dots" width="22" height="22" patternUnits="userSpaceOnUse">
              <circle cx="1.4" cy="1.4" r="1.4" class="dot" />
            </pattern>
          </defs>
          <g :transform="`translate(${transform.x} ${transform.y}) scale(${transform.k})`">
            <rect x="-3000" y="-3000" width="7000" height="7000" fill="url(#yq-dots)" />
            <text v-for="row in genRows" :key="row.gen" x="14" :y="row.y + 4" class="gen-label">{{ row.label }}</text>
            <path v-for="(e, i) in layout.edges" :key="i" :d="e.path" fill="none"
              :class="['edge', e.type, { hot: edgeHot(e) }]" />
            <g v-for="n in layout.nodes" :key="n.id" class="node" :class="{ on: selId === n.id }"
              :transform="`translate(${n.x} ${n.y})`" @click="selectNode(n.id)">
              <title>{{ n.member.name }} · {{ store.kinship(n.member.id) }} · {{ kindLabel(n.member) }}</title>
              <rect x="-62" y="-54" width="124" height="108" rx="16" class="node-card" />
              <clipPath :id="'clip-' + n.id"><circle cx="0" cy="-24" r="20" /></clipPath>
              <image v-if="n.member.avatar" draggable="false" :href="assetUrl(n.member.avatar)" x="-20" y="-44" width="40" height="40" preserveAspectRatio="xMidYMid slice" :clip-path="'url(#clip-' + n.id + ')'" />
              <template v-else><circle cx="0" cy="-24" r="20" class="node-avatar" :class="{ deceased: n.member.kind === 'deceased' }" /><text x="0" y="-17" text-anchor="middle" class="node-initial">{{ initial(n.member) }}</text></template>
              <text x="0" y="18" text-anchor="middle" class="node-name">{{ shortName(n.member.name) }}</text>
              <text x="0" y="38" text-anchor="middle" class="node-sub">{{ nodeSub(n.member) }}</text>
              <circle v-if="n.member.kind === 'account'" cx="50" cy="-42" r="5" class="account-dot" />
            </g>
          </g>
        </svg>
        <p v-if="!layout.nodes.length" class="empty">图谱里还没有人物，先在「我的家人」添加成员。</p>
        <div class="graph-float-tools" aria-label="图谱视图工具">
          <button @click="zoomBy(1.2)" aria-label="放大">＋</button>
          <span>{{ Math.round(transform.k * 100) }}%</span>
          <button @click="zoomBy(1 / 1.2)" aria-label="缩小">－</button>
          <button class="wide" @click="resetView">恢复视图</button>
          <button class="wide" @click="centerSelected">自动居中</button>
          <button class="wide" @click="fitView">适应屏幕</button>
        </div>
      </div>

      <div v-else class="card tree-card">
        <p class="muted">按真实父母/配偶关系展开；配偶显示在同一行，子女缩进在父母之下。点名字在右侧查看。</p>
        <div v-for="row in treeData.rows" :key="row.member.id" class="tree-row"
          :style="{ paddingLeft: 8 + row.depth * 26 + 'px' }">
          <button v-if="row.hasChildren" class="tree-toggle" @click="toggleTree(row.member.id)">
            {{ collapsed[row.member.id] ? '▸' : '▾' }}</button>
          <span v-else class="tree-toggle placeholder">·</span>
          <button class="tree-name" :class="{ on: selId === row.member.id }" @click="selectNode(row.member.id)">
            {{ row.member.name }} <span class="muted">{{ store.kinship(row.member.id) }} · {{ genLabel(row.member.gen) }}</span>
          </button>
          <span v-if="row.spouse" class="muted">配偶
            <button class="link-btn" @click="selectNode(row.spouse.id)">{{ row.spouse.name }}</button></span>
          <span class="badge" :class="kindClass(row.member)">{{ kindLabel(row.member) }}</span>
        </div>
        <template v-if="treeData.other.length">
          <h3 class="tree-other-title">其他人物（暂未挂到家谱主干）</h3>
          <div v-for="m in treeData.other" :key="m.id" class="tree-row">
            <span class="tree-toggle placeholder">·</span>
            <button class="tree-name" :class="{ on: selId === m.id }" @click="selectNode(m.id)">
              {{ m.name }} <span class="muted">{{ store.kinship(m.id) }} · {{ genLabel(m.gen) }}</span></button>
            <span class="badge" :class="kindClass(m)">{{ kindLabel(m) }}</span>
          </div>
        </template>
        <p v-if="!treeData.rows.length && !treeData.other.length" class="empty">图谱里还没有人物。</p>
      </div>

      <!-- 右侧详情面板 -->
      <aside class="card panel">
        <template v-if="selected">
          <div class="row">
            <span class="avatar big" :class="{ deceased: selected.kind === 'deceased' }"><SafeImg v-if="selected.avatar" :src="selected.avatar" :alt="selected.name" class="avatar-img" /><template v-else>{{ initial(selected) }}</template></span>
            <div class="grow">
              <h3>{{ selected.name }}</h3>
              <p class="sub">{{ store.kinshipSub(selected) }} · {{ genLabel(selected.gen) }}
                <template v-if="selected.birth"> · 生于 {{ selected.birth }}</template></p>
              <div class="badges">
                <span class="badge" :class="kindClass(selected)">{{ kindLabel(selected) }}</span>
                <span v-if="selected.role === '管理员'" class="badge admin">管理员</span>
                <span v-if="selected.kind === 'relative' && selected.role === '未加入'" class="badge plain">未加入</span>
              </div>
            </div>
          </div>
          <p>{{ selected.bio || '还没有简介。' }}</p>

          <div class="rel-lines">
            <p v-if="relationsOf(selected).spouse">配偶：
              <button class="link-btn" @click="selectNode(relationsOf(selected).spouse.id)">{{ relationsOf(selected).spouse.name }}</button></p>
            <p v-if="relationsOf(selected).parents.length">父母：
              <template v-for="(p, i) in relationsOf(selected).parents" :key="p.id">
                <button class="link-btn" @click="selectNode(p.id)">{{ p.name }}</button><span v-if="i < relationsOf(selected).parents.length - 1">、</span>
              </template></p>
            <p v-if="relationsOf(selected).children.length">子女：
              <template v-for="(p, i) in relationsOf(selected).children" :key="p.id">
                <button class="link-btn" @click="selectNode(p.id)">{{ p.name }}</button><span v-if="i < relationsOf(selected).children.length - 1">、</span>
              </template></p>
            <p v-if="relationsOf(selected).siblings.length">兄弟姐妹：
              <template v-for="(p, i) in relationsOf(selected).siblings" :key="p.id">
                <button class="link-btn" @click="selectNode(p.id)">{{ p.name }}</button><span v-if="i < relationsOf(selected).siblings.length - 1">、</span>
              </template></p>
            <p v-if="!hasRelSummary(selected)" class="muted">还没有记录关系，可在下方添加亲属建立。</p>
          </div>

          <h3 class="panel-title">关联照片</h3>
          <div v-if="selPhotos.length" class="thumb-grid">
            <button v-for="p in selPhotos.slice(0, 6)" :key="p.id" class="thumb-btn" @click="router.push('/photos')">
              <SafeImg :src="p.src" :alt="p.title" class="thumb" /><span>{{ p.title }}</span>
            </button>
          </div>
          <p v-else class="muted">还没有关联照片。</p>

          <h3 class="panel-title">故事</h3>
          <div v-if="selStories.length">
            <button v-for="s in selStories" :key="s.id" class="listitem" @click="router.push('/stories/' + s.id)">
              <Icon name="book" /><span class="grow">{{ s.title }}</span><span class="muted">{{ s.date }}</span>
            </button>
          </div>
          <p v-else class="muted">还没有故事。</p>

          <h3 class="panel-title">采访</h3>
          <div v-if="selInterviews.length">
            <button v-for="i in selInterviews" :key="i.id" class="listitem"
              @click="router.push('/ai/interview?member=' + selected.id)">
              <Icon name="mic" /><span class="grow">{{ i.topic }}</span><span class="muted">{{ i.date }} · {{ i.status }}</span>
            </button>
          </div>
          <p v-else class="muted">还没有采访记录。</p>

          <div class="row wrap-gap actions">
            <button class="btn" @click="router.push('/members/' + selected.id)">查看档案</button>
            <button class="btn ghost" @click="router.push('/members/' + selected.id + '?edit=1')">编辑资料</button>
            <button class="btn ghost" @click="router.push('/ai/interview?member=' + selected.id)">邀请讲述</button>
          </div>

          <h3 class="panel-title">添加亲属</h3>
          <div class="row wrap-gap">
            <button v-for="k in RELATION_KINDS" :key="k" class="btn soft" @click="openAdd(k)">添加{{ k }}</button>
          </div>

          <form v-if="addKind" class="sub-form" @submit.prevent="submitAddRelative">
            <h3>为「{{ selected.name }}」添加{{ addKind }}</h3>
            <p v-if="addKind === '父母' && relationsOf(selected).parents.length >= 2" class="warn">
              已有两位父母，不能再添加；如需调整请用下方「编辑关系」。</p>
            <div class="row wrap-gap">
              <label class="radio"><input type="radio" value="new" v-model="relForm.mode" /> 新建人物</label>
              <label class="radio"><input type="radio" value="existing" v-model="relForm.mode" /> 关联已有成员</label>
            </div>
            <template v-if="relForm.mode === 'new'">
              <label class="f"><span>姓名 *</span><input class="input" v-model.trim="relForm.name" :placeholder="'例如：' + addKind + '的姓名'" /></label>
              <label class="f"><span>称谓</span><input class="input" v-model.trim="relForm.relation" :placeholder="relationHint" /></label>
              <label class="f"><span>出生日期</span><input class="input" type="date" v-model="relForm.birth" /></label>
              <label class="f"><span>简介</span><textarea class="input" rows="2" v-model="relForm.bio" /></label>
            </template>
            <label v-else class="f"><span>选择已有成员</span>
              <select class="input" v-model="relForm.existingId">
                <option value="" disabled>请选择</option>
                <option v-for="m in addCandidates" :key="m.id" :value="m.id">
                  {{ m.name }}（{{ store.kinship(m.id) }} · {{ kindLabel(m) }}）</option>
              </select>
              <span v-if="!addCandidates.length" class="muted">没有可关联的成员（可能都已有关关系或已有配偶）。</span>
            </label>
            <div class="row">
              <button class="btn" type="submit">建立关系</button>
              <button class="btn ghost" type="button" @click="addKind = null">取消</button>
            </div>
          </form>

          <div v-if="store.mode==='demo'" class="row wrap-gap actions">
            <button class="btn ghost" @click="showEditRel ? (showEditRel = false) : openEditRel()">
              {{ showEditRel ? '收起关系编辑' : '编辑关系' }}</button>
          </div>

          <form v-if="showEditRel && store.mode==='demo'" class="sub-form" @submit.prevent="saveEditRel">
            <h3>编辑「{{ selected.name }}」的关系</h3>
            <label class="f"><span>称谓</span><input class="input" v-model.trim="editRel.relation" /></label>
            <label class="f"><span>辈分（0=曾祖辈，1=祖辈，2=父母辈，3=我们这一代，4=子女辈）</span>
              <input class="input" type="number" step="1" v-model.number="editRel.gen" /></label>
            <label class="f"><span>配偶</span>
              <select class="input" v-model="editRel.spouseId">
                <option value="">无配偶</option>
                <option v-for="m in spouseCandidates" :key="m.id" :value="m.id">{{ m.name }}（{{ store.kinship(m.id) }}）</option>
              </select></label>
            <div class="f">
              <span class="f-label">父母（最多选 2 位，已选 {{ editRel.parentIds.length }} 位）</span>
              <label v-for="m in parentCandidates" :key="m.id" class="check-row">
                <input type="checkbox" :value="m.id" v-model="editRel.parentIds"
                  :disabled="!editRel.parentIds.includes(m.id) && editRel.parentIds.length >= 2" />
                {{ m.name }} <span class="muted">{{ store.kinship(m.id) }} · {{ genLabel(m.gen) }}</span>
              </label>
              <p v-if="!parentCandidates.length" class="muted">没有可选择的父母人选。</p>
            </div>
            <div class="row">
              <button class="btn" type="submit">保存关系</button>
              <button class="btn ghost" type="button" @click="showEditRel = false">取消</button>
            </div>

            <h3 class="panel-title">删除关系</h3>
            <p class="muted">只解除关系，不删除人物资料。</p>
            <div class="unlink-list">
              <div v-if="relationsOf(selected).spouse" class="between">
                <span>配偶：{{ relationsOf(selected).spouse.name }}</span>
                <button class="btn ghost danger-text" type="button"
                  @click="confirmUnlink('配偶', relationsOf(selected).spouse)">解除配偶</button>
              </div>
              <div v-for="p in relationsOf(selected).parents" :key="'p' + p.id" class="between">
                <span>父母：{{ p.name }}</span>
                <button class="btn ghost danger-text" type="button" @click="confirmUnlink('父母', p)">解除</button>
              </div>
              <div v-for="p in relationsOf(selected).children" :key="'c' + p.id" class="between">
                <span>子女：{{ p.name }}</span>
                <button class="btn ghost danger-text" type="button" @click="confirmUnlink('子女', p)">解除亲子</button>
              </div>
              <div v-for="p in explicitSiblings(selected)" :key="'s' + p.id" class="between">
                <span>兄弟姐妹：{{ p.name }}</span>
                <button class="btn ghost danger-text" type="button" @click="confirmUnlink('兄弟姐妹', p)">解除</button>
              </div>
              <p v-if="!hasRelSummary(selected)" class="muted">当前没有可解除的关系。</p>
            </div>
          </form>
        </template>
        <p v-else class="muted">点选图谱中的人物查看详情。</p>
      </aside>
    </div>

    <!-- 未关联人物 -->
    <template v-if="unlinkedMembers.length">
      <h2>待关联人物</h2>
      <p class="sub">这些人物还没有确认与家人的关系，不出现在图谱画布上；建立关系后会自动进入图谱。</p>
      <div class="grid g2">
        <div v-for="m in unlinkedMembers" :key="m.id" class="card">
          <div class="row">
            <span class="avatar"><SafeImg v-if="m.avatar" :src="m.avatar" :alt="m.name" class="avatar-img" /><template v-else>{{ initial(m) }}</template></span>
            <div class="grow">
              <h3>{{ m.name }}</h3>
              <p class="sub">{{ m.relation || '关系待确认' }} · {{ kindLabel(m) }}</p>
            </div>
            <button class="btn ghost" @click="selectNode(m.id)">查看</button>
          </div>
          <p class="muted">{{ m.bio || '还没有简介。' }}</p>
          <form v-if="unlinkedForms[m.id]" class="link-form" @submit.prevent="submitLink(m)">
            <span>「{{ m.name }}」是</span>
            <select class="input inline" v-model="unlinkedForms[m.id].targetId">
              <option v-for="t in linkTargets" :key="t.id" :value="t.id">{{ t.name }}（{{ store.kinship(t.id) }}）</option>
            </select>
            <span>的</span>
            <select class="input inline" v-model="unlinkedForms[m.id].kind">
              <option v-for="k in RELATION_KINDS" :key="k" :value="k">{{ k }}</option>
            </select>
            <button class="btn" type="submit">建立关系</button>
          </form>
        </div>
      </div>
    </template>
  </div>
</template>

<script>
// 一个 SFC 承载三个页面组件：默认导出 PeopleView 用 view prop 切换模板，
// 对外导出 MembersView / MemberDetailView / GraphView（路由按此导入）。
import { ref, reactive, computed, watch, onMounted, nextTick, defineComponent, h } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/Icon.vue'
import SafeImg from '../components/SafeImg.vue'
import { useStore, nid } from '../store.js'
import { layoutGraph } from '../lib/graph.js'
import { resolveAsset } from '../assets/photos.js'
const assetUrl = src => resolveAsset(src)
import { addRelative, unlinkRelation, setParents, setSpouse, hasAnyRelation, RELATION_KINDS } from '../lib/relations.js'

const ROLE_OPTIONS = ['管理员', '家人', '未加入', '已故', '待关联']
const KIND_OPTIONS = [
  { value: 'account', label: '账户成员（已加入）' },
  { value: 'relative', label: '图谱人物（未加入）' },
  { value: 'deceased', label: '已故亲人' },
  { value: 'unlinked', label: '待关联人物' },
]
const KIND_FILTERS = [
  { value: 'all', label: '全部' }, { value: 'account', label: '账户成员' },
  { value: 'relative', label: '图谱人物' }, { value: 'deceased', label: '已故' }, { value: 'unlinked', label: '待关联' },
]
const GEN_LABELS = { '-1': '高祖辈', 0: '曾祖辈', 1: '祖辈', 2: '父母辈', 3: '我们这一代', 4: '子女辈', 5: '孙辈' }
const genLabel = gen => GEN_LABELS[gen] || `第 ${gen} 代`
const initial = m => (m && m.name ? String(m.name).trim().charAt(0) : '?')
const shortName = name => (String(name || '').length > 7 ? String(name).slice(0, 7) + '…' : String(name || ''))

function ageOf(birth) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth || ''))
  if (!match) return null
  const now = new Date()
  let age = now.getFullYear() - (+match[1])
  const md = (now.getMonth() + 1) * 100 + now.getDate()
  if (md < (+match[2]) * 100 + (+match[3])) age--
  return age >= 0 && age <= 130 ? age : null
}
// 已故亲人不按今年算年龄（无逝世日期不编造享年）
const ageText = m => {
  if (!m || m.kind === 'deceased') return ''
  const age = ageOf(m.birth)
  return age == null ? '' : `${age} 岁`
}
const kindLabel = m => ({ account: '账户成员', relative: '图谱人物', deceased: '已故', unlinked: '待关联' }[m.kind] || '图谱人物')
const kindClass = m => ({ account: 'account', relative: 'relative', deceased: 'deceased', unlinked: 'unlinked' }[m.kind] || 'relative')
// 类型与角色保持一致：已故/待关联同步角色，其余不擅自改用户填写的角色
function normalizeKindRole(form) {
  if (form.kind === 'deceased') form.role = '已故'
  else if (form.kind === 'unlinked') form.role = '待关联'
  else if (form.kind === 'account' && ['未加入', '待关联', '已故'].includes(form.role)) form.role = '家人'
  else if (form.kind === 'relative' && ['待关联', '已故'].includes(form.role)) form.role = '未加入'
}

const PeopleView = {
  name: 'PeopleView',
  props: { view: { type: String, default: 'members' } },
  components: { Icon, SafeImg },
  setup(props) {
    const store = useStore()
    const route = useRoute()
    const router = useRouter()

    const memberById = id => store.members.find(m => m.id === id) || null
    const photosOf = id => store.photos.filter(p => Array.isArray(p.members) && p.members.includes(id))
    const storiesOf = id => store.stories.filter(s => Array.isArray(s.members) && s.members.includes(id))
    const interviewsOf = id => store.interviews.filter(i => i.member === id)
    function relationsOf(m) {
      if (!m) return { spouse: null, parents: [], children: [], siblings: [] }
      const parents = (Array.isArray(m.parents) ? m.parents : []).map(memberById).filter(Boolean)
      const parentIds = new Set(parents.map(p => p.id))
      const siblingIds = new Set(Array.isArray(m.siblings) ? m.siblings : [])
      const siblings = store.members.filter(o => o.id !== m.id &&
        (siblingIds.has(o.id) || (Array.isArray(o.parents) && o.parents.some(pid => parentIds.has(pid)))))
      return {
        spouse: m.partner ? memberById(m.partner) : null,
        parents,
        children: store.members.filter(o => Array.isArray(o.parents) && o.parents.includes(m.id)),
        siblings,
      }
    }
    const explicitSiblings = m => (Array.isArray(m.siblings) ? m.siblings : []).map(memberById).filter(Boolean)
    const hasRelSummary = m => {
      const r = relationsOf(m)
      return !!(r.spouse || r.parents.length || r.children.length || r.siblings.length)
    }
    const countByKind = kind => store.members.filter(m => m.kind === kind).length
    const viewerOptions = computed(() => store.mode === 'real'
      ? store.members.filter(m => m.id === store.viewerId)
      : store.members.filter(m => m.kind === 'account'))
    const linkCandidates = computed(() => store.members.filter(m => m.kind !== 'account'))
    const linkCandidate = ref('')
    const linkBusy = ref(false)
    watch(linkCandidates, list => {
      if (!linkCandidate.value || !list.some(m => m.id === linkCandidate.value)) {
        const pending = store.pendingLink?.personId ? 'p' + store.pendingLink.personId : ''
        linkCandidate.value = (pending && list.some(m => m.id === pending) && list.find(m => m.id === pending)?.kind !== 'deceased')
          ? pending : (list.find(m => m.kind !== 'deceased')?.id || '')
      }
    }, { immediate: true })
    async function confirmMyLink() {
      const id = String(linkCandidate.value || '').replace(/^p/, '')
      if (!id) return store.say('请选择要确认的人物')
      linkBusy.value = true
      try {
        await store.confirmSelfLink(Number(id))
        store.say('已确认你的家庭人物身份，称谓已按此身份计算')
      } catch (e) {
        store.say(e?.message || '确认关联失败，请重试')
      } finally { linkBusy.value = false }
    }
    async function unlinkMyIdentity() {
      store.ask({ title: '解除人物关联？', body: '解除后当前账户不再以该人物身份计算称谓；人物资料与家庭权限均不受影响。', ok: '解除', onOk: async () => {
        try { await store.unlinkSelf(); store.say('已解除人物关联') } catch (e) { store.say(e?.message || '解除失败') }
      } })
    }
    const customName = ref('')
    watch(() => [route.params.id, store.viewerId, store.kinshipMode], () => {
      const m = detailMember.value
      customName.value = m ? (store.customNames[`${store.viewerId}:${m.id}`] || '') : ''
    })
    async function saveCustomName() {
      const m = detailMember.value; if (!m) return
      if (store.mode === 'real') {
        const ok = await store.setCustomName(m.id, customName.value)
        if (!ok) return
        store.say(customName.value ? `已保存称呼「${customName.value}」，只影响当前账户` : '已恢复系统称谓')
        return
      }
      store.setCustomName(m.id, customName.value)
      store.say(customName.value ? `已保存称呼「${customName.value}」，只影响当前视角` : '已恢复系统称谓')
    }
    function clearCustomName() { customName.value = ''; saveCustomName() }

    // ---------- 我的家人 ----------
    const showAdd = ref(false)
    const memberQuery = ref('')
    const kindFilter = ref('all')
    const blankMemberForm = () => ({ name: '', relation: '', birth: '', bio: '', gen: 3, role: '未加入', kind: 'relative' })
    const memberForm = reactive(blankMemberForm())
    const filteredMembers = computed(() => store.members.filter(m =>
      (kindFilter.value === 'all' || m.kind === kindFilter.value) &&
      (!memberQuery.value || m.name.includes(memberQuery.value) || String(m.relation || '').includes(memberQuery.value) || store.kinship(m.id).includes(memberQuery.value))))
    function invite() {
      store.ask({
        title: '邀请家人',
        body: `邀请码：${store.family.inviteCode}\n家人注册后输入邀请码即可加入（${store.mode === 'real' ? '真实家庭邀请码' : '体验模拟'}）。`,
        ok: '复制邀请码',
        onOk: () => { navigator.clipboard?.writeText(store.family.inviteCode); store.say('邀请码已复制') },
      })
    }
    async function submitAddMember() {
      if (!memberForm.name) return store.say('请填写姓名')
      if (!Number.isInteger(memberForm.gen)) return store.say('辈分请填写整数')
      normalizeKindRole(memberForm)
      const member = await store.addMember({
        id: nid('m'), name: memberForm.name, relation: memberForm.relation || '家人',
        gen: memberForm.gen, role: memberForm.role, kind: memberForm.kind,
        birth: memberForm.birth || '', bio: memberForm.bio || '', partner: null, parents: [], siblings: [],
      })
      if (!member) return
      Object.assign(memberForm, blankMemberForm())
      showAdd.value = false
      store.say(`已添加「${member.name}」，可在家族图谱里建立关系`)
    }

    // ---------- 成员详情 ----------
    const detailMember = computed(() => memberById(route.params.id))
    const detailPhotos = computed(() => (detailMember.value ? photosOf(detailMember.value.id) : []))
    const detailStories = computed(() => (detailMember.value ? storiesOf(detailMember.value.id) : []))
    const detailInterviews = computed(() => (detailMember.value ? interviewsOf(detailMember.value.id) : []))
    const detailTimeline = computed(() => {
      const m = detailMember.value
      if (!m) return []
      const items = []
      if (m.birth) items.push({ date: m.birth, icon: 'calendar', text: `${m.name} 出生` })
      detailPhotos.value.forEach(p => items.push({ date: p.date || '', icon: 'image', text: `照片《${p.title}》${p.place ? ' · ' + p.place : ''}` }))
      detailStories.value.forEach(s => items.push({ date: s.date || '', icon: 'book', text: `故事《${s.title}》` }))
      detailInterviews.value.forEach(i => items.push({ date: i.date || '', icon: 'mic', text: `采访「${i.topic}」· ${i.status}` }))
      return items.sort((a, b) => String(a.date || '9999').localeCompare(String(b.date || '9999')))
    })
    const editing = ref(false)
    const editForm = reactive({ name: '', relation: '', birth: '', bio: '', gen: 3, role: '家人', kind: 'relative' })
    function openEdit() {
      const m = detailMember.value
      if (!m) return
      Object.assign(editForm, {
        name: m.name, relation: m.relation || '', birth: m.birth || '', bio: m.bio || '',
        gen: Number.isFinite(+m.gen) ? +m.gen : 3, role: m.role || '家人', kind: m.kind || 'relative',
      })
      editing.value = true
    }
    async function saveEdit() {
      const m = detailMember.value
      if (!m) return
      if (!editForm.name) return store.say('请填写姓名')
      if (!Number.isInteger(editForm.gen)) return store.say('辈分请填写整数')
      normalizeKindRole(editForm)
      if (store.mode === 'real') {
        const updated = await store.updateMember(m.id, {
          name: editForm.name, birth: editForm.birth || '', bio: editForm.bio || '',
          sex: editForm.sex ?? undefined, kind: editForm.kind,
        })
        if (!updated) return
        editing.value = false
        store.say('资料已保存')
        return
      }
      // 只写入表单内容，绝不自动追加文字
      Object.assign(m, {
        name: editForm.name, relation: editForm.relation || '家人', birth: editForm.birth || '',
        bio: editForm.bio || '', gen: editForm.gen, role: editForm.role, kind: editForm.kind,
      })
      store.save()
      editing.value = false
      store.say('资料已保存')
    }
    watch(() => [route.params.id, route.query.edit], () => {
      if (props.view !== 'detail') return
      editing.value = false
      if (route.query.edit === '1') openEdit()
    }, { immediate: true })

    // ---------- 家族图谱 ----------
    const mode = ref('graph')
    const layout = computed(() => layoutGraph(store.members))
    const unlinkedMembers = computed(() => store.members.filter(m =>
      m.kind === 'unlinked' && !hasAnyRelation(store.members, m)))
    const selId = ref(
      (route.query.member && memberById(route.query.member) && route.query.member) ||
      (memberById('m5') ? 'm5' : (layout.value.nodes[0]?.id || store.members[0]?.id || null)))
    const selected = computed(() => memberById(selId.value))
    const selPhotos = computed(() => (selected.value ? photosOf(selected.value.id) : []))
    const selStories = computed(() => (selected.value ? storiesOf(selected.value.id) : []))
    const selInterviews = computed(() => (selected.value ? interviewsOf(selected.value.id) : []))
    const genRows = computed(() => {
      const rows = new Map()
      layout.value.nodes.forEach(n => { if (!rows.has(n.gen)) rows.set(n.gen, { gen: n.gen, y: n.y, label: genLabel(n.gen) }) })
      return [...rows.values()]
    })
    const nodeSub = m => `${store.kinship(m.id)}${m.kind === 'deceased' ? ' · 已故' : ageText(m) ? ' · ' + ageText(m) : ''}`
    const edgeHot = e => !!selId.value && (e.from === selId.value || e.to === selId.value ||
      (Array.isArray(e.parents) && e.parents.includes(selId.value)))

    // 画布变换：平移 + 缩放
    const svgWrap = ref(null)
    const transform = reactive({ x: 0, y: 0, k: 1 })
    const canvasSize = () => ({
      w: svgWrap.value?.clientWidth || 820,
      h: svgWrap.value?.clientHeight || 560,
    })
    const clampK = k => Math.min(2.5, Math.max(0.25, k))
    function fitView() {
      const { w, h } = canvasSize()
      const { width, height } = layout.value
      transform.k = clampK(Math.min(w / width, h / height, 1.1))
      transform.x = (w - width * transform.k) / 2
      transform.y = (h - height * transform.k) / 2
    }
    function resetView() { // 恢复 100% 并把整图居中
      const { w, h } = canvasSize()
      transform.k = 1
      transform.x = (w - layout.value.width) / 2
      transform.y = (h - layout.value.height) / 2
    }
    function centerOnNode(id) {
      const node = layout.value.nodes.find(n => n.id === id)
      if (!node) return false
      const { w, h } = canvasSize()
      transform.x = w / 2 - node.x * transform.k
      transform.y = h / 2 - node.y * transform.k
      return true
    }
    function centerSelected() { // 自动居中到选中人物（不在画布上则居中整图）
      if (!centerOnNode(selId.value)) resetView()
    }
    function zoomBy(factor, px, py) {
      const { w, h } = canvasSize()
      const cx = px == null ? w / 2 : px
      const cy = py == null ? h / 2 : py
      const k = clampK(transform.k * factor)
      transform.x = cx - (cx - transform.x) * (k / transform.k)
      transform.y = cy - (cy - transform.y) * (k / transform.k)
      transform.k = k
    }
    function onWheel(e) {
      const rect = svgWrap.value?.getBoundingClientRect()
      if (!rect) return
      zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - rect.left, e.clientY - rect.top)
    }
    let drag = null
    let suppressClickUntil = 0
    const pointers = new Map()
    let pinch = null
    function onPointerDown(e) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), k: transform.k }
        drag = null
        return
      }
      drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, x: transform.x, y: transform.y, moved: false }
    }
    function onPointerMove(e) {
      if (!pointers.has(e.pointerId)) return
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pinch && pointers.size === 2) {
        e.preventDefault()
        const [a, b] = [...pointers.values()]
        const dist = Math.hypot(a.x - b.x, a.y - b.y)
        if (pinch.dist > 0) {
          const rect = svgWrap.value?.getBoundingClientRect()
          const cx = rect ? (a.x + b.x) / 2 - rect.left : undefined
          const cy = rect ? (a.y + b.y) / 2 - rect.top : undefined
          const targetK = clampK(pinch.k * dist / pinch.dist)
          zoomBy(targetK / transform.k, cx, cy)
        }
        suppressClickUntil = Date.now() + 250
        return
      }
      if (!drag || e.pointerId !== drag.id) return
      const dx = e.clientX - drag.startX
      const dy = e.clientY - drag.startY
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 6) {
        drag.moved = true
        // 仅在真正拖动时捕获指针：pointerdown 即捕获会把 click 重定向到 svg，导致节点点选失效
        try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch (err) { /* 个别环境不支持捕获时仍可拖动 */ }
      }
      if (drag.moved) {
        e.preventDefault() // 拖动画布时不选中姓名/称谓文字
        window.getSelection?.()?.removeAllRanges?.()
        transform.x = drag.x + dx; transform.y = drag.y + dy
      }
    }
    function onPointerUp(e) {
      pointers.delete(e.pointerId)
      if (pointers.size < 2) pinch = null
      if (drag && e.pointerId === drag.id && drag.moved) suppressClickUntil = Date.now() + 250
      if (!drag || e.pointerId === drag.id) drag = null
    }
    function selectNode(id) {
      if (Date.now() < suppressClickUntil) return // 刚拖动画布，不算点选
      selId.value = id
      addKind.value = null
      showEditRel.value = false
    }

    // 搜索定位
    const searchQ = ref('')
    const searchResults = computed(() => !searchQ.value ? [] : store.members.filter(m =>
      m.name.includes(searchQ.value) || String(m.relation || '').includes(searchQ.value)).slice(0, 8))
    function locateMember(m) {
      selId.value = m.id
      searchQ.value = ''
      mode.value = 'graph'
      nextTick(() => {
        if (!centerOnNode(m.id)) store.say(`「${m.name}」是待关联人物，还不在图谱画布上`)
      })
    }
    function locateSearch() {
      const first = searchResults.value[0]
      if (first) locateMember(first)
      else if (searchQ.value) store.say(`没有找到「${searchQ.value}」`)
    }

    // 家谱树：由真实 parents/partner 展开，配偶同行、子女缩进
    const collapsed = reactive({})
    const toggleTree = id => { collapsed[id] = !collapsed[id] }
    const treeData = computed(() => {
      const inGraph = new Set(layout.value.nodes.map(n => n.id))
      const members = store.members.filter(m => inGraph.has(m.id))
      const byId = new Map(members.map(m => [m.id, m]))
      const parentsIn = m => (Array.isArray(m.parents) ? m.parents : []).filter(id => byId.has(id))
      const spouseOf = m => (m.partner && byId.has(m.partner) ? byId.get(m.partner) : null)
      const childrenOfUnit = m => {
        const ids = new Set([m.id, ...(spouseOf(m) ? [spouseOf(m).id] : [])])
        return members.filter(o => (Array.isArray(o.parents) ? o.parents : []).some(pid => ids.has(pid)))
          .sort((a, b) => String(a.birth || '9999').localeCompare(String(b.birth || '9999')))
      }
      const isRoot = m => {
        if (parentsIn(m).length) return false
        const spouse = spouseOf(m)
        if (!spouse) return true
        if (parentsIn(spouse).length) return false // 嫁入/娶入的一方不单独成根，显示在配偶行
        // 夫妻都无父母记录时只让一位成根（出生较早者），避免整棵树重复
        return String(m.birth || '9999') < String(spouse.birth || '9999') ||
          (String(m.birth || '') === String(spouse.birth || '') && m.id < spouse.id)
      }
      const rows = []
      const visited = new Set()
      const walk = (m, depth, path) => {
        if (visited.has(m.id) || path.has(m.id)) return
        visited.add(m.id)
        const spouse = spouseOf(m)
        if (spouse) visited.add(spouse.id)
        const children = childrenOfUnit(m).filter(c => !visited.has(c.id))
        rows.push({ member: m, spouse, depth, hasChildren: children.length > 0 })
        if (collapsed[m.id]) { children.forEach(c => visited.add(c.id)); return }
        children.forEach(c => walk(c, depth + 1, new Set([...path, m.id])))
      }
      members.filter(isRoot)
        .sort((a, b) => (a.gen - b.gen) || String(a.birth || '9999').localeCompare(String(b.birth || '9999')))
        .forEach(m => walk(m, 0, new Set()))
      return { rows, other: members.filter(m => !visited.has(m.id)) }
    })

    // 添加亲属表单（新建 / 关联已有二选一）
    const addKind = ref(null)
    const relForm = reactive({ mode: 'new', existingId: '', name: '', relation: '', birth: '', bio: '' })
    const relationHint = computed(() => ({
      父母: '例如：父亲 / 母亲', 配偶: '例如：妻子 / 丈夫',
      子女: '例如：儿子 / 女儿', 兄弟姐妹: '例如：哥哥 / 妹妹',
    }[addKind.value] || ''))
    const addCandidates = computed(() => {
      const sel = selected.value
      if (!sel || !addKind.value) return []
      const r = relationsOf(sel)
      return store.members.filter(m => {
        if (m.id === sel.id) return false
        if (addKind.value === '配偶') return !m.partner && !r.parents.includes(m) && !r.children.includes(m)
        if (addKind.value === '父母') return !r.parents.includes(m) && !r.children.includes(m) && r.spouse?.id !== m.id
        if (addKind.value === '子女') return !r.children.includes(m) && !r.parents.includes(m) &&
          r.spouse?.id !== m.id && (Array.isArray(m.parents) ? m.parents.length : 0) < 2
        return !r.siblings.includes(m) && !r.parents.includes(m) && !r.children.includes(m) && r.spouse?.id !== m.id
      })
    })
    function openAdd(kind) {
      addKind.value = kind
      showEditRel.value = false
      Object.assign(relForm, { mode: 'new', existingId: '', name: '', relation: kind, birth: '', bio: '' })
    }
    function realRelationSpec(kind, fromId, toId) {
      if (kind === '父母') return { fromPersonId: toId, toPersonId: fromId, relationType: 'parent' }
      if (kind === '子女') return { fromPersonId: fromId, toPersonId: toId, relationType: 'parent' }
      if (kind === '配偶') return { fromPersonId: fromId, toPersonId: toId, relationType: 'spouse' }
      return { fromPersonId: fromId, toPersonId: toId, relationType: 'sibling' }
    }
    async function submitAddRelative() {
      const sel = selected.value
      if (!sel || !addKind.value) return
      if (store.mode === 'real') {
        let targetId = relForm.existingId
        if (relForm.mode === 'new') {
          if (!relForm.name) return store.say('请填写姓名')
          const created = await store.addMember({
            id: nid('m'), name: relForm.name, sex: '', birth: relForm.birth || '',
            bio: relForm.bio || '', kind: 'relative'
          })
          if (!created) return
          targetId = created.id
        } else {
          if (!targetId) return store.say('请选择要关联的已有成员')
        }
        const ok = await store.addRelationship(realRelationSpec(addKind.value, sel.id, targetId))
        if (!ok) return
        const kind = addKind.value
        addKind.value = null
        selId.value = targetId
        store.say(`已把「${memberById(targetId)?.name || '人物'}」设为「${sel.name}」的${kind}`)
        nextTick(() => centerOnNode(targetId))
        return
      }
      let person
      if (relForm.mode === 'existing') {
        if (!relForm.existingId) return store.say('请选择要关联的已有成员')
        person = relForm.existingId
      } else {
        if (!relForm.name) return store.say('请填写姓名')
        person = {
          id: nid('m'), name: relForm.name, relation: relForm.relation || addKind.value,
          gen: sel.gen, role: '未加入', kind: 'relative', birth: relForm.birth || '',
          bio: relForm.bio || '', partner: null, parents: [], siblings: [],
        }
      }
      const result = addRelative(store.members, sel.id, addKind.value, person)
      if (!result) {
        return store.say('无法建立该关系：可能已存在、父母已满 2 位、对方已有配偶，或与现有关系冲突')
      }
      store.save()
      const kind = addKind.value
      addKind.value = null
      selId.value = result.id
      store.say(`已把「${result.name}」设为「${sel.name}」的${kind}`)
      nextTick(() => centerOnNode(result.id))
    }

    // 编辑关系表单
    const showEditRel = ref(false)
    const editRel = reactive({ relation: '', gen: 3, spouseId: '', parentIds: [] })
    function openEditRel() {
      const sel = selected.value
      if (!sel) return
      addKind.value = null
      Object.assign(editRel, {
        relation: sel.relation || '', gen: Number.isFinite(+sel.gen) ? +sel.gen : 3,
        spouseId: sel.partner || '',
        parentIds: [...(Array.isArray(sel.parents) ? sel.parents : [])],
      })
      showEditRel.value = true
    }
    const spouseCandidates = computed(() => {
      const sel = selected.value
      if (!sel) return []
      const r = relationsOf(sel)
      return store.members.filter(m => m.id !== sel.id &&
        (!m.partner || m.partner === sel.id) && !r.parents.includes(m) && !r.children.includes(m))
    })
    const parentCandidates = computed(() => {
      const sel = selected.value
      if (!sel) return []
      const r = relationsOf(sel)
      return store.members.filter(m => m.id !== sel.id && !r.children.includes(m) &&
        m.id !== (editRel.spouseId || sel.partner))
    })
    function saveEditRel() {
      const sel = selected.value
      if (!sel) return
      if (!Number.isInteger(editRel.gen)) return store.say('辈分请填写整数')
      if (editRel.parentIds.length > 2) return store.say('父母最多选 2 位')
      // 先配偶、再父母、最后称谓/辈分（手工辈分覆盖自动校正）；任一步失败都不保存
      if ((sel.partner || '') !== editRel.spouseId) {
        const ok = editRel.spouseId ? setSpouse(store.members, sel.id, editRel.spouseId)
          : setSpouse(store.members, sel.id, null)
        if (!ok) return store.say('配偶设置失败：对方可能已有配偶，或与现有关系冲突')
      }
      if (!setParents(store.members, sel.id, editRel.parentIds)) {
        return store.say('父母设置失败：请检查是否选了后代或超过 2 位')
      }
      sel.relation = editRel.relation || '家人'
      sel.gen = editRel.gen
      store.save()
      showEditRel.value = false
      store.say('关系已保存，图谱已更新')
    }
    function confirmUnlink(kind, other) {
      const sel = selected.value
      if (!sel || !other) return
      store.ask({
        title: '解除关系',
        body: `确定解除「${sel.name}」与「${other.name}」的${kind}关系吗？人物资料不会被删除。`,
        ok: '解除',
        onOk: () => {
          if (unlinkRelation(store.members, sel.id, kind, other.id)) {
            store.save()
            store.say('关系已解除，图谱已更新')
            if (showEditRel.value) openEditRel()
          } else store.say('该关系不存在或已解除')
        },
      })
    }

    // 未关联人物建立关系
    const linkTargets = computed(() => layout.value.nodes.map(n => n.member))
    const unlinkedForms = reactive({})
    watch(unlinkedMembers, list => {
      const fallback = linkTargets.value.find(m => m.id === 'm5') || linkTargets.value[0]
      list.forEach(m => {
        if (!unlinkedForms[m.id]) unlinkedForms[m.id] = { targetId: fallback?.id || '', kind: '子女' }
        else if (!memberById(unlinkedForms[m.id].targetId)) unlinkedForms[m.id].targetId = fallback?.id || ''
      })
    }, { immediate: true })
    async function submitLink(m) {
      const form = unlinkedForms[m.id]
      if (!form?.targetId) return store.say('请选择要关联的家人')
      const target = memberById(form.targetId)
      if (store.mode === 'real') {
        const ok = await store.addRelationship(realRelationSpec(form.kind, form.targetId, m.id))
        if (!ok) return
        selId.value = m.id
        store.say(`「${m.name}」已作为「${target.name}」的${form.kind}进入图谱`)
        nextTick(() => centerOnNode(m.id))
        return
      }
      const result = addRelative(store.members, form.targetId, form.kind, m.id)
      if (!result) return store.say('无法建立该关系：可能父母已满 2 位、对方已有配偶，或与现有关系冲突')
      store.save()
      selId.value = m.id
      store.say(`「${m.name}」已作为「${target.name}」的${form.kind}进入图谱`)
      nextTick(() => centerOnNode(m.id))
    }

    onMounted(() => { if (props.view === 'graph') nextTick(fitView) })
    watch(mode, value => { if (value === 'graph') nextTick(fitView) })
    watch(() => store.members.length, () => {
      if (!selId.value || !memberById(selId.value)) selId.value = layout.value.nodes[0]?.id || null
    })

    return {
      store, router, view: props.view,
      ROLE_OPTIONS, KIND_OPTIONS, KIND_FILTERS, RELATION_KINDS,
      genLabel, initial, assetUrl, shortName, ageText, kindLabel, kindClass,
      relationsOf, explicitSiblings, hasRelSummary, countByKind,
      showAdd, memberQuery, kindFilter, memberForm, filteredMembers, invite, submitAddMember, viewerOptions,
      linkCandidates, linkCandidate, linkBusy, confirmMyLink, unlinkMyIdentity,
      customName, saveCustomName, clearCustomName,
      detailMember, detailPhotos, detailStories, detailInterviews, detailTimeline,
      editing, editForm, openEdit, saveEdit,
      mode, layout, unlinkedMembers, selId, selected, selPhotos, selStories, selInterviews,
      genRows, nodeSub, edgeHot, svgWrap, transform,
      fitView, resetView, centerSelected, zoomBy, onWheel,
      onPointerDown, onPointerMove, onPointerUp, selectNode,
      searchQ, searchResults, locateMember, locateSearch,
      collapsed, toggleTree, treeData,
      addKind, relForm, relationHint, addCandidates, openAdd, submitAddRelative,
      showEditRel, editRel, openEditRel, spouseCandidates, parentCandidates, saveEditRel, confirmUnlink,
      linkTargets, unlinkedForms, submitLink,
    }
  },
}

export default PeopleView
export const MembersView = defineComponent({
  name: 'MembersView', setup: () => () => h(PeopleView, { view: 'members' }),
})
export const MemberDetailView = defineComponent({
  name: 'MemberDetailView', setup: () => () => h(PeopleView, { view: 'detail' }),
})
export const GraphView = defineComponent({
  name: 'GraphView', setup: () => () => h(PeopleView, { view: 'graph' }),
})
</script>

<style scoped>
.wrap-gap { flex-wrap: wrap; gap: 12px; }
.grow { flex: 1; min-width: 0; }
.block { display: block; }
.toolbar { margin: 16px 0; align-items: flex-start; }
.search-input { max-width: 260px; width: min(260px, 100%); }
.form-card { margin: 18px 0; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 18px; }
.member-card { text-align: left; width: 100%; min-width: 0; overflow-wrap: anywhere; }
.avatar-img { width: 100%; height: 100%; object-fit: cover; border-radius: 50%; }
.member-card h3, .panel h3 { margin: 0; }
.avatar.big { width: 76px; height: 76px; font-size: 32px; }
.avatar.small { width: 34px; height: 34px; font-size: 15px; }
.avatar.deceased { background: #8a8a8e; }
.badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
.badge { font-size: 12px; font-weight: 700; padding: 2px 9px; border-radius: 999px; background: var(--field); color: var(--sub); }
.badge.account { background: var(--blush); color: var(--burgundy); }
.badge.relative { background: #eef3ea; color: #4a6b45; }
.badge.deceased { background: #ececee; color: #6e6e73; }
.badge.unlinked { background: #fbf0dc; color: var(--warn); }
.badge.admin { background: var(--gold); color: #fff; }
.badge.plain { background: transparent; border: 1px solid var(--line); }
.bio-line { margin: 6px 0 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.detail-head { margin-top: 16px; }
.actions { margin-top: 16px; }
.edit-form, .sub-form { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--line); }
.rel-summary { margin-top: 18px; }
.rel-lines p { margin: 6px 0; }
.link-btn { color: var(--burgundy); font-weight: 700; padding: 0 2px; }
.link-btn:hover { text-decoration: underline; }
.list-card { padding: 6px 20px; }
.date-col { flex: none; min-width: 96px; }
.search-box { position: relative; }
.search-results { position: absolute; top: calc(100% + 6px); left: 0; width: 320px; z-index: 30; padding: 6px 14px; }
.search-results .pad { padding: 8px 0; margin: 0; }
.graph-layout { align-items: start; }
.graph-canvas { position: relative; overflow: hidden; }
.graph-svg { display: block; width: 100%; height: 560px; touch-action: none; cursor: grab; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.graph-canvas { user-select: none; -webkit-user-select: none; }
.graph-svg image { pointer-events: none; }
.graph-svg text { user-select: none; -webkit-user-select: none; }
.graph-float-tools { position: absolute; right: 14px; bottom: 14px; z-index: 5; display: flex; align-items: center; gap: 4px; background: var(--surface); border: 1px solid var(--line); border-radius: 999px; padding: 5px 8px; box-shadow: var(--shadow); max-width: calc(100% - 28px); flex-wrap: wrap; justify-content: flex-end; }
.graph-float-tools button { min-width: 34px; height: 34px; padding: 0 8px; border-radius: 999px; font-weight: 700; color: var(--sub); }
.graph-float-tools button:hover { background: var(--blush); color: var(--burgundy); }
.graph-float-tools button.wide { font-size: 13px; }
.graph-float-tools span { font-size: 12.5px; color: var(--muted); min-width: 40px; text-align: center; }
.kinship-bar { margin: 16px 0 4px; padding: 14px 18px; }
.kinship-bar p { margin: 8px 0 0; }
.kinship-field > span { display: block; font-weight: 600; margin-bottom: 6px; }
.kinship-field .input { width: auto; min-width: 150px; }
.custom-name { margin-top: 12px; max-width: 420px; }
.graph-svg:active { cursor: grabbing; }
.dot { fill: var(--line); }
.gen-label { fill: var(--muted); font-size: 13px; font-weight: 700; }
.edge { stroke: #c9c2c6; stroke-width: 2; }
.edge.spouse { stroke: var(--gold); stroke-width: 2.5; }
.edge.hot { stroke: var(--burgundy); stroke-width: 3.5; }
.node { cursor: pointer; }
.node-card { fill: var(--surface); stroke: var(--line); stroke-width: 2; }
.node:hover .node-card { stroke: var(--gold); }
.node.on .node-card { stroke: var(--burgundy); stroke-width: 3.5; }
.node-avatar { fill: var(--burgundy); }
.node-avatar.deceased { fill: #8a8a8e; }
.node-initial { fill: #fff; font-size: 17px; font-weight: 700; }
.node-name { fill: var(--ink); font-size: 16px; font-weight: 700; }
.node-sub { fill: var(--muted); font-size: 12.5px; }
.account-dot { fill: var(--gold); stroke: var(--surface); stroke-width: 2; }
.tree-card { min-height: 420px; }
.tree-row { display: flex; align-items: center; gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.tree-row:last-child { border-bottom: 0; }
.tree-toggle { width: 24px; height: 24px; border-radius: 7px; background: var(--field); flex: none; }
.tree-toggle.placeholder { background: transparent; color: var(--muted); text-align: center; }
.tree-name { font-weight: 700; padding: 4px 8px; border-radius: 8px; text-align: left; }
.tree-name.on { background: var(--blush); color: var(--burgundy); }
.tree-other-title { margin-top: 22px; }
.panel { position: sticky; top: 18px; }
.panel-title { margin: 20px 0 8px; }
.thumb-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.thumb-btn { padding: 0; text-align: left; font-size: 12px; color: var(--muted); }
.thumb-btn .thumb { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 10px; }
.thumb-btn span { display: block; margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.radio { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
.f-label { display: block; font-weight: 600; margin-bottom: 6px; }
.check-row { display: flex; align-items: center; gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--line); }
.check-row:last-child { border-bottom: 0; }
.warn { color: var(--danger); font-weight: 600; }
.unlink-list > div { padding: 8px 0; border-bottom: 1px solid var(--line); }
.unlink-list > div:last-child { border-bottom: 0; }
.danger-text { color: var(--danger); }
.link-form { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.link-form .inline { width: auto; flex: 1; min-width: 130px; }
@media (max-width: 900px) {
  .form-grid { grid-template-columns: 1fr; }
  .panel { position: static; min-width: 0; }
  .graph-svg { height: 480px; }
  .graph-layout { grid-template-columns: minmax(0, 1fr); }
  .graph-layout > * { min-width: 0; max-width: 100%; }
  .search-box { flex: 1 1 150px; min-width: 0; }
  .search-results { width: min(320px, calc(100vw - 36px)); }
  .kinship-field .input { min-width: 0; width: 100%; }
  .kinship-field { flex: 1 1 140px; min-width: 0; }
}
</style>
