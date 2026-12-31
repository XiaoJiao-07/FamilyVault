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
 <label v-if="tab==='register'" class="f"><span>家庭名称</span><input class="input" v-model="familyName" placeholder="例如：陈家"/></label>
 <label v-if="tab==='register'" class="f"><span>你的称呼</span><input class="input" v-model="displayName" placeholder="完善个人资料：显示名称"/></label>
 <label v-if="tab==='join'" class="f"><span>家庭邀请码</span><input class="input" v-model="code" placeholder="例如 YQ-2026-CHEN"/></label>
 <div v-if="forgotMode" class="card" style="margin-top:16px"><h3>找回密码（模拟流程）</h3>
  <label class="f"><span>用户名或手机号</span><input class="input" v-model="resetId" placeholder="输入注册时的用户名"/></label>
  <label class="f"><span>验证码（演示任意 4 位）</span><input class="input" v-model="resetCode" placeholder="例如 1234"/></label>
  <label class="f"><span>新密码（至少 8 位）</span><input class="input" type="password" v-model="resetPwd"/></label>
  <p v-if="resetErr" class="err">{{resetErr}}</p>
  <div class="row"><button class="btn" @click="doReset">重置密码</button><button class="btn ghost" @click="forgotMode=false">取消</button></div>
  <p class="muted">真实密码重置由 WorkBuddy 接入认证系统，此处不采集真实密码。</p></div>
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
const store=useStore(),router=useRouter(),tab=ref('login'),name=ref(''),pwd=ref(''),code=ref(''),show=ref(false),familyName=ref(''),displayName=ref(''),forgotMode=ref(false),resetId=ref(''),resetCode=ref(''),resetPwd=ref(''),resetErr=ref('')
function demo(){store.loginDemo();router.push('/')}
function submit(){
 if(tab.value==='join'&&!/^YQ-[A-Za-z0-9-]+$/.test(code.value.trim()))return store.say('邀请码格式不正确，应为 YQ- 开头')
 if(tab.value!=='join'&&(!name.value.trim()||pwd.value.length<8))return store.say('请输入用户名和至少 8 位密码（模拟校验）')
 if(tab.value==='register'){
   if(familyName.value.trim())store.family.name=familyName.value.trim()
   if(displayName.value.trim())store.updateUser({name:displayName.value.trim()})
 }
 store.loginDemo(); store.say(tab.value==='register'?'家庭已创建，进入体验模式（模拟认证）':tab.value==='join'?'已加入家庭，进入体验模式（模拟认证）':'登录成功，进入体验模式（模拟认证）')
 router.push('/') }
function doReset(){
 if(!resetId.value.trim())return resetErr.value='请填写用户名或手机号'
 if(resetCode.value.trim().length<4)return resetErr.value='验证码至少 4 位'
 if(resetPwd.value.length<8)return resetErr.value='新密码至少 8 位'
 resetErr.value='';forgotMode.value=false;resetPwd.value='';store.say('密码已重置（模拟），请用新密码登录')}
function forgot(){forgotMode.value=true}
function doc(t){store.ask({title:t,body:t==='隐私政策'?'家庭照片、录音与故事属于敏感数据。体验模式数据只保存在本机浏览器，不上传。正式版隐私政策待法务定稿后发布，不承诺未实现能力（如端到端加密尚未实现）。':'使用映亲即表示同意：不上传违法内容；家庭数据归家庭所有；我们不出售家庭数据、不以私人照片做广告。正式版协议待定稿。',ok:'知道了'})}
</script>
