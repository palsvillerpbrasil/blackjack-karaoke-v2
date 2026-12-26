/* TELÃO ANIMADO + TELA SEMPRE LIGADA (patch 2.5.6)
   Arquivo novo e independente: não altera nenhuma função do telao.html. */
(function(){
'use strict';
var BASE='/assets/telao/',doc=document;
function el(tag,cls,parent){var e=doc.createElement(tag);if(cls)e.className=cls;if(parent)parent.appendChild(e);return e}
function rnd(a,b){return a+Math.random()*(b-a)}

/* ===== 1. MANTER A TELA LIGADA ===== */
var lock=null,asking=false,lockInfo='aguardando';
function keepAwake(){
 if(!('wakeLock' in navigator)){lockInfo='não disponível neste navegador';return}
 if(lock||asking||doc.visibilityState!=='visible')return;
 asking=true;
 navigator.wakeLock.request('screen').then(function(l){
  asking=false;lock=l;lockInfo='ATIVO';
  l.addEventListener('release',function(){lock=null;lockInfo='liberado, pedindo de novo';setTimeout(keepAwake,1000)});
 },function(e){asking=false;lockInfo='recusado ('+(e&&e.name)+')'});
}
var video=el('video','bwt-video');
video.muted=true;video.defaultMuted=true;video.loop=true;video.autoplay=true;
['muted','autoplay','loop','playsinline','webkit-playsinline'].forEach(function(a){video.setAttribute(a,'')});
video.setAttribute('aria-hidden','true');video.preload='auto';video.tabIndex=-1;
video.src=BASE+'telao-ambiente.mp4';
doc.body.insertBefore(video,doc.body.firstChild);
function playVideo(){
 if(doc.visibilityState!=='visible')return;
 if(video.error){video.load()}
 if(video.paused){var p=video.play();if(p&&p.catch)p.catch(function(){})}
}
video.addEventListener('pause',function(){setTimeout(playVideo,500)});
function guard(){keepAwake();playVideo()}
guard();
setInterval(guard,15000);
doc.addEventListener('visibilitychange',guard);
['click','keydown','touchstart'].forEach(function(n){doc.addEventListener(n,guard)});

/* ===== 2. PARTÍCULAS ===== */
var dust=el('div','bwt-dust',doc.body);dust.setAttribute('aria-hidden','true');
for(var i=0;i<16;i++){
 var d=el('i','',dust),s=rnd(2,5),t=rnd(14,26);
 d.style.cssText='left:'+rnd(1,98)+'%;width:'+s+'px;height:'+s+'px;animation-duration:'+t+'s;animation-delay:'+(-rnd(0,t))+'s';
}

/* ===== 3. PAINEL DA FILA ===== */
function replay(node,cls){node.classList.remove(cls);void node.offsetWidth;node.classList.add(cls)}
[].forEach.call(doc.querySelectorAll('.board .slot'),function(slot){
 var fx=el('div','bwt-card',slot);fx.setAttribute('aria-hidden','true');
 var isCurrent=slot.classList.contains('current');
 if(isCurrent){
  el('div','bwt-glow',fx);
  var eq=el('div','bwt-eq',fx);
  for(var b=0;b<27;b++){el('i','',eq).style.animationDelay=(-rnd(0,3)).toFixed(2)+'s'}
 }
 el('div','bwt-sheen',fx);
 if(isCurrent){el('div','bwt-edge t',fx);el('div','bwt-edge b',fx)}
 var parts=slot.querySelectorAll('.song,.people,.table'),last=null;
 function read(){return [].map.call(parts,function(p){return p.textContent}).join('|')}
 function check(){
  var now=read();if(now===last)return;
  var first=last===null;last=now;
  if(isCurrent)slot.classList.toggle('bwt-playing',parts[0].textContent!=='—');
  if(!first)[].forEach.call(parts,function(p){replay(p,'bwt-change')});
 }
 check();
 new MutationObserver(check).observe(slot,{childList:true,subtree:true,characterData:true});
});
var count=doc.getElementById('availableCount');
if(count){
 var lastCount=count.textContent;
 new MutationObserver(function(){if(count.textContent!==lastCount){lastCount=count.textContent;replay(count,'bwt-pop')}}).observe(count,{childList:true,characterData:true,subtree:true});
}

/* ===== 4. BOAS-VINDAS ===== */
function buildWelcome(){
 var host=doc.getElementById('welcomeScreen');if(!host)return;
 var root=doc.createElement('div');root.className='bww';root.setAttribute('aria-hidden','true');
 var cam=el('div','bww-cam',root);
 function img(cls,file,parent){var m=el('img',cls,parent);m.alt='';m.src=BASE+file;return m}
 img('bww-full','boas-vindas-fundo.jpg',cam);
 el('div','bww-floor',cam);
 ['a','b','c','d'].forEach(function(k){el('div','bww-beam '+k,cam)});
 ['','r2','r3'].forEach(function(k){el('div','bww-ring '+k,cam)});
 /* equalizador: mesmas posições das barras da arte original */
 var seg=[22,14,19,11,16,12,9,10,7,8,5,6,4],pitch=1.45;
 [0,1].forEach(function(side){
  seg.forEach(function(n,i){
   var c=el('div','bww-col',cam),h=n*pitch;
   c.style.cssText=(side?'right':'left')+':'+(0.35+i*1.42)+'%;width:1.05%;height:'+h+'%;top:'+(84.5-h)+'%;opacity:'+(0.8-i*0.05).toFixed(2);
   var b=el('i','k'+((i+side)%3+1),c);
   b.style.setProperty('--s',(100/n)+'%');
   b.style.backgroundSize='100% '+(100/n)+'%';
   b.style.animationDelay=(-rnd(0,2)).toFixed(2)+'s';
  });
 });
 el('div','bww-star',cam);
 var arc=el('div','bww-arcx',cam);el('i','',arc);
 function text(cls,file){img('',file,el('div','bww-t '+cls,cam))}
 ['w1','w2','w3','w4'].forEach(function(k){text('bww-w bww-'+k,'boas-vindas-texto1.webp')});
 text('bww-g1','boas-vindas-texto2.webp');text('bww-g2','boas-vindas-texto2.webp');
 var sh=el('div','bww-shine',cam);el('i','',sh);
 text('bww-tag','boas-vindas-texto3.webp');text('bww-script','boas-vindas-texto4.webp');
 el('div','bww-curtain',root);
 /* só substitui a arte parada depois que tudo carregou; se algo falhar, a arte original continua */
 var imgs=[].slice.call(root.querySelectorAll('img')),left=imgs.length,bad=false;
 function done(){if(--left===0&&!bad)host.appendChild(root)}
 imgs.forEach(function(m){if(m.complete&&m.naturalWidth)done();else{m.onload=done;m.onerror=function(){bad=true}}});
}
buildWelcome();

/* ===== 4b. LETREIRO "MÚSICAS NA FILA" ===== */
(function(){
 var bar=el('div','bwl',doc.body);
 el('div','bwl-line',bar);
 var tag=el('div','bwl-tag',bar),ic=el('div','bwl-ic',tag);
 for(var k=0;k<4;k++)el('i','',ic);
 var tt=el('div','bwl-tt',tag);
 el('b','',tt).textContent='MÚSICAS NA FILA';el('span','',tt).textContent='EM ORDEM ALEATÓRIA';
 var view=el('div','bwl-view',bar),base=null,pending=null,running=false,lastShown=0,items=[],timer=null;
 function close(){
  if(!running)return;clearTimeout(timer);
  bar.classList.remove('on');doc.body.classList.remove('bwl-open');
  setTimeout(function(){view.innerHTML='';running=false},900);
 }
 function open(){
  running=true;pending=null;lastShown=Date.now();view.innerHTML='';
  var track=el('div','bwl-track',view);
  function add(){items.forEach(function(it){
   var c=el('div','bwl-item',track);
   el('b','',c).textContent=it.name;el('span','',c).textContent=it.song;
  })}
  add();
  /* com pouca gente na fila, repete para dar tempo de todo mundo ler */
  if(items.length<4){add();add()}
  bar.classList.add('on');doc.body.classList.add('bwl-open');
  var from=view.offsetWidth,dist=from+track.scrollWidth,secs=dist/(window.innerWidth*.12);
  track.style.transform='translate3d('+from+'px,0,0)';
  setTimeout(function(){
   track.style.transition='transform '+secs+'s linear';
   track.style.transform='translate3d('+(from-dist)+'px,0,0)';
   timer=setTimeout(close,secs*1000+200);
  },900);
 }
 window.addEventListener('bj:status',function(ev){
  var s=ev.detail||{},t=s.queueTicker;
  /* telas especiais têm prioridade: o letreiro espera elas saírem */
  var busy=!s.event||s.showUpcoming||s.raffle||s.thanksActive||(s.awards&&s.awards.active)||(s.specialWelcome&&s.specialWelcome.active)||(s.birthday&&s.birthday.active);
  if(running&&busy){close();return}
  if(!t)return;
  if(!base){base={seq:t.sequence,slot:t.slot,min:t.interval_minutes};return}
  if(t.sequence!==base.seq){base.seq=t.sequence;pending='manual'}
  if(t.interval_minutes!==base.min){base.min=t.interval_minutes;base.slot=t.slot}
  if(t.slot!==base.slot){
   base.slot=t.slot;
   /* não repete logo depois de o ADM ter mostrado pelo botão */
   if(!pending&&Date.now()-lastShown>120000)pending='auto';
  }
  items=t.items||[];
  if(!items.length){pending=null;return}
  if(pending&&!running&&!busy)open();
 });
})();

/* ===== 5. DIAGNÓSTICO: /telao.html?diagnostico=1 ===== */
if(/[?&]diagnostico=1/.test(location.search)){
 var box=el('div','bwt-diag',doc.body),start=Date.now();
 setInterval(function(){box.textContent='Bloqueio de descanso: '+lockInfo+'\nVídeo de fundo: '+(video.error?'ERRO':video.paused?'PARADO':'RODANDO')+'\nLigado há: '+Math.floor((Date.now()-start)/60000)+' min'},1000);
}
})();
