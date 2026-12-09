export const CI_SUITES=['browser','discord','wallet','services'];

const integrationFiles={
  wallet:['firestore','firestore-v2','firestore-state-cache'],
  services:['firestore-backup','firestore-highlights','firestore-live-migration','cloud-rest','cloud-runtime','cloud-welcome','cloud-backup-scale','compact-backup','segmented-runtime','customer-recovery','test-data-reset','yakyuken-playtest','discord-test'],
};

export function verificationPlan({ci=false,full=false,suite='all',node=process.execPath,integrationNode=node}={}){
  if(suite!=='all'&&(!ci||!CI_SUITES.includes(suite)))throw new Error('Use --suite='+CI_SUITES.join('|')+' with --ci');
  const step=(id,label,args,dependsOn=[],executable=node)=>({id,label,args,dependsOn,executable});
  const steps=[];
  if(suite==='all'||suite==='browser'||suite==='discord'||suite==='services'){
    steps.push(
      step('unit','一般回歸',['--test','tests/*.test.js']),
      step('build','前端建置',['node_modules/vite/bin/vite.js','build']),
      step('worker','遊戲 Worker dry-run',['scripts/cloud/cloud-local.js','build'],['build']),
      step('monitor-build','監控 Worker dry-run',['scripts/cloud/cloud-local.js','monitor-build']),
      step('sdk','Discord SDK 安全與登入',['scripts/qa/discord-sdk.js']),
      step('startup','啟動失敗回收',['scripts/qa/startup-resources.js']),
      step('dealer','荷官資源與影格',['scripts/qa/dealer-resources.js']),
      step('numbers','數字繪製像素',['scripts/qa/number-rendering.js']),
      step('reels','停輪體驗',['scripts/qa/reel-experience.js']),
      step('security','正式建置 CSP 與錢包',['scripts/qa/security-smoke.js'],['build']),
    );
    if(ci)steps.push(
      step('discord-test-ui','Discord 測試活動雙遊戲',['scripts/qa/discord-test-activity.js']),
      step('yakyuken-reward','野球拳造型與領獎順序',['scripts/qa/yakyuken-reward.js']),
      step('arcade-production','正式雙遊戲發布與收藏隔離',['scripts/qa/arcade-release.js','--production']),
      step('arcade-preflight','正式雙遊戲設定與發布產物',['scripts/qa/arcade-preflight.js','production-arcade']),
      step('reels-stress','慢幀與輸入延遲',['scripts/qa/reel-experience.js','--slow-frames','--slow-input']),
      step('security-stress','CSP 延遲通知',['scripts/qa/security-smoke.js','--delayed-csp-report'],['build']),
    );
  }
  if((full||ci)&&!['browser','discord'].includes(suite)){
    const files=suite==='all'?Object.values(integrationFiles).flat():integrationFiles[suite];
    steps.push(step('firestore','Firestore SDK／REST／workerd／恢復',[
      'scripts/qa/test-firestore.js',...files.map(name=>`tests/${name}.integration.js`),
    ],suite==='wallet'?[]:['worker'],integrationNode));
    if(suite!=='wallet')steps.push(step('monitor','監控 workerd',['--test','tests/monitor-runtime.integration.js'],['monitor-build'],integrationNode));
  }
  // The Discord fixture builds its own isolated frontend and keeps both accounts
  // together, preserving the cross-player assertions without shared runner state.
  if(suite==='discord')return steps.filter(step=>step.id==='discord-test-ui');
  if(suite==='browser')return steps.filter(step=>!['worker','monitor-build','discord-test-ui','arcade-preflight'].includes(step.id));
  if(suite==='services')return steps.filter(step=>['build','worker','monitor-build','arcade-preflight','firestore','monitor'].includes(step.id));
  return steps;
}
