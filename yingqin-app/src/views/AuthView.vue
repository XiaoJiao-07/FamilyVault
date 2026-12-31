<template><div class="auth"><div class="auth-card">
 <div style="text-align:center"><BrandMark :size="64" style="margin:0 auto"/><h1 style="margin-top:16px">映亲 Yingqin</h1>
 <p class="sub">每一代人，共同书写一个故事。<br>让照片有声音，让家人的故事留下来。</p></div>
 <div class="row" style="justify-content:center;margin:20px 0">
  <button class="chip" :class="{on:tab==='login'}" @click="tab='login'">登录</button>
  <button class="chip" :class="{on:tab==='register'}" @click="tab='register'">注册</button>
  <button class="chip" :class="{on:tab==='join'}" @click="tab='join'">邀请码加入</button></div>
 <template v-if="tab!=='join'">
  <label class="f"><span>用户名</span><input class="input" v-model="name" placeholder="请输入用户名"/></label>
  <label class="f"><span>密码</span><div class="row"><input class="input" :type="show?'text':'password'" v-model="pwd" placeholder="请输入密码"/><button class="btn ghost" @click="show=!show">{{show?'隐藏':'显示'}}</button></div></label>
  <button v-if="tab==='login'" class="muted" @click="forgot">忘记密码？</button>
 </template>
 <label v-else class="f"><span>家庭邀请码</span><input class="input" v-model="code" placeholder="例如 YQ-2026-CHEN"/></label>
 <button class="btn" style="width:100%;justify-content:center;margin-top:16px" @click="submit">{{tab==='login'?'登录':tab==='register'?'注册并创建家庭':'加入家庭'}}</button>
 <button class="btn soft" style="width:100%;justify-content:center;margin-top:12px" @click="demo">进入体验模式（虚构家庭）</button>
 <p class="muted" style="text-align:center;margin-top:18px">手机号 / 验证码登录为预留入口，真实认证由 WorkBuddy 接入。<br>
 <button class="muted" @click="doc('用户协议')">用户协议</button> · <button class="muted" @click="doc('隐私政策')">隐私政策</button></p>
</div></div>
<div v-if="store.toast" class="toast">{{store.toast}}</div>
<div v-if="store.modal" class="modal-wrap" @click.self="store.modal=null"><div class="modal"><h3>{{store.modal.title}}</h3><p class="sub" style="white-space:pre-line">{{store.modal.body}}</p><div class="row" style="justify-content:flex-end"><button class="btn" @click="store.modal=null">知道了</button></div></div></div>
</template>
<script setup>
import { ref } from 'vue'; import { useRouter } from 'vue-router'; import BrandMark from '../components/BrandMark.vue'; import { useStore } from '../store.js'
const store=useStore(),router=useRouter(),tab=ref('login'),name=ref(''),pwd=ref(''),code=ref(''),show=ref(false)
function demo(){store.loginDemo();router.push('/')}
function submit(){ if(tab.value==='join'&&!code.value.trim())return store.say('请输入邀请码')
 if(tab.value!=='join'&&(!name.value.trim()||pwd.value.length<4))return store.say('请输入用户名和至少4位密码（模拟校验）')
 store.ask({title:'模拟认证',body:'真实登录/注册由 WorkBuddy 接入现有认证系统，本页不影响真实账户。点确定进入体验模式继续浏览。',ok:'进入体验'})
 store.loginDemo(); router.push('/') }
function forgot(){store.ask({title:'找回密码',body:'真实密码重置将通过已绑定方式完成（WorkBuddy 接入）。体验模式可直接进入体验。',ok:'知道了'})}
function doc(t){store.ask({title:t,body:t==='隐私政策'?'家庭照片、录音与故事属于敏感数据。体验模式数据只保存在本机浏览器，不上传。正式版隐私政策待法务定稿后发布，不承诺未实现能力（如端到端加密尚未实现）。':'使用映亲即表示同意：不上传违法内容；家庭数据归家庭所有；我们不出售家庭数据、不以私人照片做广告。正式版协议待定稿。',ok:'知道了'})}
</script>
