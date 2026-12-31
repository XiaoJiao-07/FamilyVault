// M12 Mock 数据层：全部虚构家庭，与真实账户/数据库隔离。演示图为本地摄影素材（src/assets/photos.js，来源与授权见该文件头与 docs/ai-collaboration/M12_ASSETS.md），不依赖远程随机图片。
export const PHOTOS_SEED = [
 ['p1','春节全家福','2026-02-17','老宅客厅','a1',['m1','m2','m3','m4','m5','m6']],
 ['p2','院子里的午后','2025-10-03','奶奶家院子','a2',['m1','m6']],
 ['p3','敬长辈一杯','2025-12-31','老宅餐厅','a2',['m1','m2','m3']],
 ['p4','一家人探出头','2025-08-16','老宅客厅','a2',['m1','m2','m3','m4','m6']],
 ['p5','湖边野餐','2025-07-20','青山湖','a3',['m1','m2','m3','m4','m6']],
 ['p6','草地上的野餐','2025-05-01','城郊草地','a3',['m3','m4','m6']],
 ['p7','妈妈的生日宴','2025-11-08','老宅餐厅','a1',['m1','m2','m3','m4','m6']],
 ['p8','新家第一天','2024-09-01','滨江小区','a2',['m1','m2','m3','m4','m6']],
 ['p9','划船去对岸','2024-06-15','故乡河','a3',['m1','m2']],
 ['p10','爷爷讲老街的故事','2024-04-05','老宅客厅','a4',['m1','m2','m6']],
 ['p11','跟奶奶包饺子','2025-03-20','老宅厨房','a2',['m2','m6']],
 ['p12','阳光客厅合影','2023-10-02','滨江小区','a1',['m1','m2','m5','m6','m7']],
 ['p13','爷爷奶奶','2023-01-25','老宅','a4',['m1','m2']],
 ['p14','老房子的窗','1998-05-12','老宅','a4',['m1','m2']],
 ['p15','团圆饭','2026-02-16','老宅餐厅','a1',['m1','m2','m3','m4','m6']],
 ['p16','春天的田野','2025-04-12','故乡','a3',['m2','m6']],
].map(([id,title,date,place,album,members],i)=>({id,src:'asset:'+id,title,date,place,album,members,fav:i%5===0,desc:'这张照片背后的故事，等家人慢慢补上。'}))
export function seedState(){ return {
 mode:'demo', loggedIn:false, viewerId:'m5', kinshipMode:'system', customNames:{}, user:{name:'陈小觉',role:'家庭管理员',initial:'觉',avatar:'avatar:m5',bio:'把家人的故事做成映亲的人。'},
 family:{name:'陈家',coverPhotoId:'p1',coverPos:50,inviteCode:'YQ-2026-CHEN'},
 settings:{theme:'light',fontSize:'standard',elder:false,lang:'zh',notify:true,aiAssist:true,quality:'原图优先',privacyShare:false,aiConsent:true,remindDays:3,autoBackup:false},
 albums:[
  {id:'a1',name:'春节团圆',cover:'p1',desc:'每一年除夕，都要拍一张全家福',visibility:'全家可见'},
  {id:'a2',name:'日常小确幸',cover:'p3',desc:'平凡日子里的光',visibility:'全家可见'},
  {id:'a3',name:'一起去旅行',cover:'p5',desc:'走过的路，看过的山水',visibility:'全家可见'},
  {id:'a4',name:'老照片修复计划',cover:'p14',desc:'把褪色的记忆重新擦亮',visibility:'仅管理员'}],
 photos:JSON.parse(JSON.stringify(PHOTOS_SEED)),
 members:[
  {id:'m1',sex:'M',name:'陈国强',relation:'爷爷',gen:1,role:'家人',kind:'account',birth:'1948-03-12',avatar:'avatar:m1',bio:'年轻时在供销社工作，爱讲老街的故事。',partner:'m2',parents:['m8']},
  {id:'m2',sex:'F',name:'李秀兰',relation:'奶奶',gen:1,role:'家人',kind:'account',birth:'1951-07-08',avatar:'avatar:m2',bio:'种了一辈子花，阳台是她的花园。',partner:'m1',parents:[]},
  {id:'m3',sex:'M',name:'陈建军',relation:'爸爸',gen:2,role:'管理员',kind:'account',birth:'1975-11-20',avatar:'avatar:m3',bio:'家里的大厨，团圆饭都出自他手。',partner:'m4',parents:['m1','m2']},
  {id:'m4',sex:'F',name:'王小梅',relation:'妈妈',gen:2,role:'管理员',kind:'account',birth:'1977-05-16',avatar:'avatar:m4',bio:'小学老师，保存着全家几十年的相册。',partner:'m3',parents:[]},
  {id:'m5',sex:'M',name:'陈小觉',relation:'我',gen:3,role:'管理员',kind:'account',birth:'2003-03-17',avatar:'avatar:m5',bio:'把家人的故事做成映亲的人。',partner:null,parents:['m3','m4']},
  {id:'m6',sex:'F',name:'陈小满',relation:'妹妹',gen:3,role:'家人',kind:'account',birth:'2012-09-09',avatar:'avatar:m6',bio:'喜欢画画，梦想是当插画师。',partner:null,parents:['m3','m4']},
  {id:'m7',sex:'F',name:'陈小雨',relation:'堂姐',gen:3,role:'未加入',kind:'relative',birth:'2000-01-30',avatar:'avatar:m7',bio:'在外地工作，过年才回来。',partner:null,parents:[]},
  {id:'m8',sex:'M',name:'陈阿公',relation:'曾祖父',gen:0,role:'已故',kind:'deceased',birth:'1920-02-02',bio:'家族里最早留下照片的人。',partner:null,parents:[]},
  {id:'m9',sex:'',name:'待关联亲属',relation:'关系待确认',gen:2,role:'待关联',kind:'unlinked',birth:'',bio:'从老照片里认出来，还没确认关系。',partner:null,parents:[]}],
 stories:[
  {id:'s1',title:'爷爷的第一辆自行车',author:'陈国强',date:'2026-12-20',cover:'p10',body:'一九七二年，我攒了八个月工资，买下那辆凤凰牌自行车。骑回村里那天，整条老街的人都出来看。后来它载过你奶奶，载过你爸上学，最后停在老宅的屋檐下，陪了我们四十年。',members:['m1','m2'],fav:true,comments:[{by:'陈小满',text:'爷爷，下次带我去看那辆车！'}]},
  {id:'s2',title:'妈妈保存的相册',author:'王小梅',date:'2026-11-02',cover:'p14',body:'这本相册从我结婚那年开始记。照片会褪色，但每张背面的字不会——谁在哪一年、站在哪里，我都写下来了。现在把它们搬进映亲，希望你们以后也能这样记下去。',members:['m4'],fav:false,comments:[]},
  {id:'s3',title:'除夕夜的饺子',author:'陈建军',date:'2026-02-17',cover:'p15',body:'我们家的饺子有个规矩：最后一锅里包一枚硬币。去年小满吃到了，今年轮到谁，还没揭晓。',members:['m3','m6'],fav:false,comments:[{by:'陈小觉',text:'今年肯定是我。'}]}],
 capsules:[
  {id:'c1',title:'写给小满的十八岁',to:'m6',toType:'member',from:'陈小觉',fromId:'m5',createdAt:'2026-09-09',openDate:'2030-09-09',sealed:true,occasion:'成年纪念',cover:'p11',photos:['p11'],audios:[{id:'au1',title:'哥哥的一段话',duration:48}],videos:[],body:'小满，十八岁快乐。写这封信的时候你十四岁，还在为数学作业发愁。等你打开它，希望你已经去了想去的地方，也还记得奶奶院子里的花。',contributions:[],replies:[]},
  {id:'c2',title:'去年的除夕',to:'m5',toType:'member',from:'王小梅',fromId:'m4',createdAt:'2025-12-31',openDate:'2026-02-17',sealed:false,openedAt:'2026-02-17',occasion:'自定义日期',cover:'p15',photos:['p15'],audios:[{id:'au2',title:'妈妈除夕夜的留言',duration:32}],videos:[],body:'去年的我们说好，今年要把爷爷的故事录下来。我们做到了。',contributions:[],replies:[]},
  {id:'c3',title:'奶奶写给小觉的春天',to:'m5',toType:'member',from:'李秀兰',fromId:'m2',createdAt:'2026-12-20',openDate:'2027-03-20',sealed:true,occasion:'自定义日期',cover:'p2',photos:['p2','p16'],audios:[{id:'au3',title:'奶奶哼的摇篮曲',duration:65}],videos:[],body:'小觉，春天院子里的花开了，记得回来看看。奶奶给你留了种子，种在阳台上。',contributions:[],replies:[]},
  {id:'c4',title:'全家写给爷爷奶奶的金婚',to:'family',toType:'family',from:'陈家全家人',fromId:'m3',createdAt:'2026-12-25',openDate:'2027-05-20',sealed:true,occasion:'结婚纪念日',cover:'p1',photos:['p1'],audios:[],videos:[],body:'',common:true,contributions:[{byId:'m3',text:'爸、妈，谢谢你们把这个家撑了五十年。'},{byId:'m4',text:'愿你们身体健康，慢慢变老。'}],replies:[]}],
 capsuleDrafts:[
  {id:'cd1',title:'写给十年后的自己',to:'m5',toType:'self',from:'陈小觉',fromId:'m5',createdAt:'2026-12-30',openDate:'2036-12-31',sealed:false,draft:true,occasion:'自定义日期',cover:'',photos:[],audios:[],videos:[],body:'十年后的我，你还记得为什么做映亲吗……（草稿，还没写完）',contributions:[],replies:[]}],
 archives:[
  {id:'ar1',type:'历史文件',title:'爷爷写给奶奶的第一封信',date:'1971-04-02',cover:'p14',desc:'家书 · 奶奶保存了六十年',uploader:'妈妈',permission:'全家可见',members:['m1','m2']},
  {id:'ar2',type:'珍贵照片',title:'老宅落成合影',date:'1986-10-01',cover:'p8',desc:'老宅建成那天的全家合影',uploader:'爸爸',permission:'全家可见',members:['m1','m2','m3']},
  {id:'ar3',type:'证书荣誉',title:'爸爸的厨师证',date:'1999-06-18',cover:'p7',desc:'证书荣誉 · 从业二十余年',uploader:'爸爸',permission:'全家可见',members:['m3']},
  {id:'ar4',type:'家庭故事',title:'奶奶唱的摇篮曲',date:'2025-12-01',cover:'p11',desc:'录音转写稿 · 奶奶年轻时常唱',uploader:'小觉',permission:'全家可见',members:['m2']},
  {id:'ar5',type:'重要证件',title:'全家户口簿',date:'2026-09-01',cover:'p1',desc:'重要证件 · 仅管理员可见',uploader:'小觉',permission:'仅管理员',members:[]},
  {id:'ar6',type:'证书荣誉',title:'奶奶的教师荣誉证书',date:'2026-10-01',cover:'p11',desc:'证书荣誉 · 执教三十五周年',uploader:'妈妈',permission:'全家可见',members:['m2']},
  {id:'ar7',type:'珍贵照片',title:'爷爷年轻时的军装照（修复版）',date:'2026-08-01',cover:'p14',desc:'珍贵照片 · 原件在老宅抽屉',uploader:'姑姑',permission:'全家可见',members:['m1']},
  {id:'ar8',type:'家庭故事',title:'《老宅的故事》录音转写稿',date:'2026-11-01',cover:'p15',desc:'AI 采访整理稿',uploader:'小觉',permission:'全家可见',members:['m1','m2']}],
 aiChats:[
  {id:'chat1',title:'找去年春节的全家福',time:'刚刚',group:'recent',messages:[
   {who:'me',text:'帮我找去年春节的全家福'},
   {who:'ai',text:'找到了，这是去年春节在老宅客厅拍的全家福（示例检索，只用本机体验数据）。',photos:['p1','p15'],sources:['共享相册 · 春节团圆','2026-02-17']}]},
  {id:'chat2',title:'整理爷爷年轻时的照片',time:'昨天',group:'recent',messages:[
   {who:'me',text:'整理爷爷年轻时的照片'},
   {who:'ai',text:'已按年代排好爷爷相关的照片（示例整理）。点照片可查看，确认后再保存到相册。',photos:['p14','p10','p9'],sources:['家庭档案 · 珍贵照片']}]},
  {id:'chat3',title:'生成年度回忆录',time:'上周',group:'history',messages:[
   {who:'me',text:'生成 2026 年度回忆录'},
   {who:'ai',text:'年度回忆录草稿已生成（示例）：这一年的章节有春节团圆、妈妈的生日宴和团圆饭。',storyId:'s3',sources:['家庭故事 · 3 篇']}]}],
 places:[
  {id:'pl1',name:'老宅',x:38,y:42,desc:'三代人长大的地方',photos:['p1','p14','p15']},
  {id:'pl2',name:'青山湖',x:66,y:30,desc:'每年夏天都要去划船',photos:['p5','p9']},
  {id:'pl3',name:'故乡河',x:24,y:68,desc:'爷爷年轻时摆渡的河',photos:['p9','p16']},
  {id:'pl4',name:'云岭',x:80,y:62,desc:'全家第一次看日出',photos:['p6']}],
 anniversaries:[
  {id:'an1',title:'爷爷奶奶结婚纪念日',date:'2027-05-20',kind:'纪念日'},
  {id:'an2',title:'奶奶生日',date:'2027-07-08',kind:'生日'},
  {id:'an3',title:'小满生日',date:'2027-09-09',kind:'生日'}],
 heirlooms:[
  {id:'h1',title:'凤凰牌自行车',from:'陈国强',desc:'1972年买的，载过三代人。',cover:'p10'},
  {id:'h2',title:'奶奶的银手镯',from:'李秀兰',desc:'出嫁时外婆给的，内侧刻着小字。',cover:'p11'}],
 interviews:[
  {id:'i1',member:'m1',topic:'年轻时的工作',date:'2026-12-18',status:'已整理',summary:'从供销社学徒讲到老街的变迁。'}],
 notifications:[
  {id:'n1',title:'妈妈上传了 6 张照片',time:'今天 09:12',read:false,to:'/photos'},
  {id:'n2',title:'奶奶的生日还有 189 天',time:'昨天',read:false,to:'/anniversaries'},
  {id:'n3',title:'AI 回忆已生成：去年的除夕',time:'12月28日',read:true,to:'/ai/memories'}],
 interviewDraft:null, feedback:[], devices:[{id:'d1',name:'本机浏览器',last:'刚刚',current:true},{id:'d2',name:'小米 17 Pro Max（示例）',last:'昨天',current:false}], trash:[], activity:[
  {id:'ac1',text:'王小梅 上传了「团圆饭」',time:'今天 09:12'},
  {id:'ac2',text:'陈小觉 完成了一次 AI 采访',time:'昨天 20:40'},
  {id:'ac3',text:'陈小满 收藏了故事「爷爷的第一辆自行车」',time:'12月29日'}],
}}
