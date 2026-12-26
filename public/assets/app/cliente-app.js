/* App do cliente na tela inicial: mantém a mesa lida no QR Code.
   iPhone: salva o próprio link aberto (com a mesa), por isso não usa manifesto.
   Android: o app abre em "/" e recupera a última mesa lida neste aparelho. */
(function(){
 var KEY='bj_app_mesa',token=new URLSearchParams(location.search).get('m')||'';
 var ios=/iPhone|iPad|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
 try{
  if(token)localStorage.setItem(KEY,token);
  else if(window.matchMedia('(display-mode: standalone)').matches){
   var saved=localStorage.getItem(KEY);
   if(saved){location.replace('/?m='+encodeURIComponent(saved));return}
  }
 }catch(e){}
 if(!ios){var l=document.createElement('link');l.rel='manifest';l.href='/assets/app/index.webmanifest';document.head.appendChild(l)}
})();
