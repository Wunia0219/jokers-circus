import assert from 'node:assert/strict';

export async function clickSoundButton(page,{timeout}={}){
  // This header control must be reachable without scrolling. Keep Playwright's
  // actionability and hit-target checks, avoiding the CDP scroll command that
  // stalled before the click was dispatched in the Windows Chromium run.
  await page.locator('#sound').click({scroll:'none',...(timeout===undefined?{}:{timeout})});
}

export async function verifySoundButtonInput(browser){
  const context=await browser.newContext({viewport:{width:640,height:480}});
  const page=await context.newPage(),checks=[];
  const fixture=async({attributes='',style='',overlay=''}={})=>{
    await page.setContent(`<style>
      html,body{margin:0}button{position:absolute;top:16px;left:16px;width:48px;height:48px}
      ${style}
    </style><button id="sound" ${attributes}>音效</button>${overlay}`);
    await page.evaluate(()=>{
      window.soundClicks=[];delete window.soundLastX;
      document.addEventListener('click',event=>{if(event.target.closest('#sound'))soundClicks.push(event.isTrusted);},true);
      // Match the real handler: temporarily disabling the button must not hide
      // the input from the capture-phase observer.
      const button=document.querySelector('#sound');
      button.addEventListener('click',()=>{button.disabled=true;});
    });
  };
  try{
    await fixture();await clickSoundButton(page);
    assert.deepEqual(await page.evaluate(()=>soundClicks),[true],'one trusted pointer click');
    checks.push('visible sound control receives one trusted click');
    for(const [name,setup] of [
      ['disabled',{attributes:'disabled'}],
      ['covered',{overlay:'<div style="position:fixed;inset:0;z-index:10"></div>'}],
      ['outside viewport',{style:'#sound{top:1000px}'}],
      ['hidden',{style:'#sound{visibility:hidden}'}],
      ['moving',{style:'@keyframes slide{from{left:16px}to{left:400px}}#sound{animation:slide 1s linear infinite alternate}'}],
    ]){
      await fixture(setup);
      // Confirm the actual blocker in the page. Under slow frames Playwright
      // can time out before it appends a per-attempt reason to its text log.
      await page.waitForFunction(expected=>{
        const button=document.querySelector('#sound'),box=button.getBoundingClientRect();
        const x=box.x+box.width/2,y=box.y+box.height/2;
        if(button.disabled)return expected==='disabled';
        if(getComputedStyle(button).visibility==='hidden')return expected==='hidden';
        if(x<0||y<0||x>=innerWidth||y>=innerHeight)return expected==='outside viewport';
        if(document.elementFromPoint(x,y)!==button)return expected==='covered';
        const previous=window.soundLastX;
        window.soundLastX=x;
        return expected==='moving'&&previous!==undefined&&previous!==x&&button.getAnimations().some(a=>a.playState==='running');
      },name,{polling:'raf'});
      await assert.rejects(clickSoundButton(page,{timeout:500}),{name:'TimeoutError'},name+' must reject the click');
      assert.deepEqual(await page.evaluate(()=>soundClicks),[],name+' must not receive input');
      assert.deepEqual(await page.evaluate(()=>[scrollX,scrollY]),[0,0],name+' must not scroll the page');
      if(name==='moving'){
        await page.locator('#sound').evaluate(button=>{button.style.animation='none';});
        await clickSoundButton(page);
        assert.deepEqual(await page.evaluate(()=>soundClicks),[true],'the same control accepts a click once stationary');
      }
      checks.push(name+' control is rejected');
    }
    await fixture({attributes:'disabled'});
    await page.evaluate(()=>{
      const button=document.querySelector('#sound');
      setTimeout(()=>{window.soundBecameEnabled=performance.now();button.disabled=false;},100);
      button.addEventListener('click',()=>{window.soundClickedAt=performance.now();});
    });
    await clickSoundButton(page);
    assert.deepEqual(await page.evaluate(()=>soundClicks),[true]);
    assert.equal(await page.evaluate(()=>soundClickedAt>=soundBecameEnabled),true,'wait for enabled before dispatching input');
    checks.push('delayed enable waits for actionability before one trusted click');
    return checks;
  }finally{await context.close();}
}
