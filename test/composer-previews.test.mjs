import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { HttpProvider } from '../src/providers.mjs';
import { veniceEndpoint } from '../src/venice-catalog.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('model picker, larger attachments and preview tabs work in the real UI', { timeout: 90000 }, async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-composer-previews-'));
  const providers = new Map(Array.from({ length: 141 }, (_, i) => {
    const id = `local:choice-${String(i).padStart(3, '0')}`;
    return [id, { id, model: i ? `choice-${i}` : 'glm-5.3', label: i ? `Choice ${i}` : 'GLM 5.3',
      kind: 'http', tier: 'local', available: true, capabilities: { tools: true },
      async turn() { return { type: 'message', text: 'Fixture response.', finish: 'done' }; }, close() {} }];
  }));
  const veniceRows = Array.from({ length: 141 }, (_, i) => ({ id: i ? `choice-${String(i).padStart(3, '0')}` : 'glm-5.3', type: 'text',
    model_spec: { name: i ? `Venice Choice ${i}` : 'GLM 5.3', capabilities: { supportsFunctionCalling: i !== 139 }, maxCompletionTokens: 4096 } }));
  const app = await createApp({ dataDir: dir, providers, auth: false, startScheduler: false, fetchCatalog: async () => Response.json({ data: veniceRows }),
    importHomeDir: dir, overwatchHomeDir: dir, cliDiscovery: { home: dir, environment: { PATH: '' } } });
  const pool = new BrowserPool({ forceHeadless: true });
  t.after(async () => { await pool.closeAll(); await app.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const base = await app.listen(0);
  const sid = 'composer-previews';
  await pool.open(sid, { url: base, viewport: { width: 1280, height: 800 }, waitMs: 500 }, { privacy: { localOnly: false } });
  const ev = async expression => JSON.parse((await pool.evaluate(sid, { expression: `(async () => JSON.stringify((await (${expression})) ?? null))()` })).result);
  // Keep startup polling outside any single eight-second browser command.
  await waitFor(() => ev(`typeof openModelPicker === 'function' && Boolean(window.G0DApp?.getState()?.providers?.length && !refreshing)`),
    'composer fixture initial provider refresh', 30000);
  await ev(`(() => {
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    window.__uiErrors = [];
    window.addEventListener('error', e => __uiErrors.push(e.error?.stack || e.message));
    document.addEventListener('securitypolicyviolation', e => __uiErrors.push(e.violatedDirective));
    return true;
  })()`);

  await t.test('the composer can open and select a model before Settings mounts', async () => {
    // The picker can be ready while later deferred scripts are still binding
    // settings handlers. Finish startup before simulating an absent dialog.
    await waitFor(() => ev("document.readyState === 'complete'"), 'deferred UI scripts', 30000);
    const result = await ev(`(async () => {
      const settings = document.querySelector('#settings-dialog');
      settings?.remove();
      try {
        await openModelPicker(null, document.querySelector('#composer-model'));
        await choosePickerModel('local:choice-002');
        return [newConversationProviders()[0], document.querySelector('#model-picker').open];
      } finally {
        if (settings) document.body.append(settings);
      }
    })()`);
    assert.deepEqual(result, ['local:choice-002', false]);
  });

  await t.test('an unpublished Min p is distinct from an explicit zero', async () => {
    const values = await ev(`(() => {
      const container = document.createElement('div');
      container.innerHTML = '<label><input name="min_p" type="number" step="any"></label>';
      ModelParameterControls(container);
      const input = container.querySelector('[name=min_p]');
      const reset = container.querySelector('.parameter-default');
      const before = input.placeholder;
      input.value = '0';
      input.dispatchEvent(new Event('input'));
      const explicit = [input.value, reset.textContent];
      reset.click();
      return [before, ...explicit, input.value, reset.textContent];
    })()`);
    assert.deepEqual(values, ['Default', '0', 'Reset', '', 'Default']);
  });

  await t.test('141 models remain visible, scrollable and selectable', async () => {
    await ev('openModelPicker(null, document.querySelector("#composer-model"))');
    const geometry = await ev(`(() => { const list=document.querySelector('#model-picker-results'), row=list.querySelector('[data-pick-model]'); return { count:document.querySelector('#model-picker-count').textContent, height:list.clientHeight, rowHeight:row?.getBoundingClientRect().height, scrollHeight:list.scrollHeight, html:document.querySelector('#model-picker').getBoundingClientRect().toJSON() }; })()`);
    assert.match(geometry.count, /141/);
    assert.ok(geometry.height >= 150, JSON.stringify(geometry));
    assert.ok(geometry.rowHeight >= 30, JSON.stringify(geometry));
    await pool.act(sid, { action: 'click', selector: '[data-pick-model="local:choice-001"]' }, { privacy: { localOnly: false } });
    assert.equal(await ev('newConversationProviders()[0]'), 'local:choice-001');
    assert.equal(await ev('document.querySelector("#model-picker").open'), false);
  });

  await t.test('Venice catalog models are selectable in a project using the connected account', async () => {
    providers.clear();
    providers.set('venice:glm-5.3', new HttpProvider({ id: 'venice:glm-5.3', model: 'glm-5.3', label: 'GLM 5.3', baseUrl: veniceEndpoint, credential: 'fixture-only-not-a-real-key' }));
    const workspace = path.join(dir, 'project');
    await fs.mkdir(workspace);
    const task = await app.runtime.createTask({ objective: 'Inspect this disposable workspace.', workspace, providers: ['venice:glm-5.3'] });
    // A background refresh may still hold the previous 141 local providers.
    // A concurrent refresh() queues its work and returns before it is applied.
    await ev('refresh()');
    await waitFor(() => ev(`!refreshing && state.providers.length === 1 && state.providers[0].id === 'venice:glm-5.3'`),
      'Venice fixture to replace the local provider list');
    await ev(`selectTask(${JSON.stringify(task.id)})`);
    await ev(`openModelPicker(selectedId, document.querySelector('#composer-model'))`);
    assert.match(await ev('document.querySelector("#venice-count").textContent'), /141 models available/);
    assert.equal(await ev('pickerModels.length'), 80);
    assert.match(await ev('document.querySelector("#model-picker-count").textContent'), /141 models/);
    // Scroll as soon as the results render, before the browser paints the next frame.
    const moreVisible = await ev(`(async () => {
      document.querySelector('#model-picker-search').dispatchEvent(new Event('input'));
      const list = document.querySelector('#model-picker-results');
      list.scrollTop = list.scrollHeight;
      await new Promise(requestAnimationFrame);
      const more = list.querySelector('[data-picker-more]').getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      return more.top >= bounds.top && more.bottom <= bounds.bottom;
    })()`);
    assert.ok(moreVisible, 'Initial selection must not scroll Show more out of view');
    await pool.act(sid, { action: 'click', selector: '[data-picker-more]' }, { privacy: { localOnly: false } });
    assert.equal(await ev('pickerModels.length'), 141);
    assert.equal(await ev('document.querySelector(".model-picker-option.highlighted").id === document.activeElement.id'), true);
    assert.equal(await ev(`document.querySelector('[data-pick-model="venice:choice-139"]')?.disabled`), true);
    const beforeRefresh = await ev('document.querySelector("#model-picker-results").scrollTop');
    await ev('(async () => { renderModelPicker(); await new Promise(requestAnimationFrame); })()');
    assert.equal(await ev('document.querySelector("#model-picker-results").scrollTop'), beforeRefresh);
    await pool.act(sid, { action: 'click', selector: '[data-pick-model="venice:choice-140"]' }, { privacy: { localOnly: false } });
    for (let i = 0; i < 100 && await ev('document.querySelector("#model-picker").open'); i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(await ev('document.querySelector("#model-picker").open'), false, await ev('document.querySelector("#model-picker-error").textContent'));
    assert.equal(app.runtime.store.getTask(task.id).providerId, 'venice:choice-140');
    assert.equal(providers.get('venice:choice-140').model, 'choice-140');
    assert.equal(providers.get('venice:choice-140').baseUrl, veniceEndpoint);
    await ev('newConversation()');
    await ev('openModelPicker(null, document.querySelector("#composer-model"))');
    assert.ok(await ev('pickerModels.some(p => p.id.startsWith("venice-catalog:"))'));
    await ev('document.querySelector("#model-picker").close()');
    assert.deepEqual(await ev(`(() => { const previous=pendingProject; try { pendingProject={sourcePath:'/fixture'}; const models=selectableModels(null); const unsupported=models.find(m=>m.model==='choice-139'); return {catalogAliases:models.filter(m=>catalogId(m.id)).length,modelCount:models.length,unsupported:modelEligibilityReason(unsupported,null)}; } finally {pendingProject=previous;} })()`), {catalogAliases:0,modelCount:141,unsupported:'No tool support'});
    const copiedProjectRoute = await ev(`(() => { const previous=pendingProject, preferred=preferredProvider; try { pendingProject={path:'/fixture',mode:'copy'}; preferredProvider='venice-catalog:choice-001'; return newConversationProviders(); } finally {pendingProject=previous; preferredProvider=preferred;} })()`);
    assert.ok(copiedProjectRoute.length > 0);
    assert.ok(copiedProjectRoute.every(id => providers.has(id)), JSON.stringify(copiedProjectRoute));
    const routeScopes = await ev(`(() => { const previous=pendingProject, preferred=preferredProvider; try { pendingProject={path:'/fixture',mode:'copy'}; preferredProvider='venice:choice-140'; const project=newConversationProviders(); pendingProject=null; preferredProvider='venice-catalog:choice-001'; return {project,chat:newConversationProviders()}; } finally {pendingProject=previous; preferredProvider=preferred;} })()`);
    assert.equal(routeScopes.project[0], 'venice:choice-140');
    assert.ok(routeScopes.project.every(id => providers.has(id)));
    assert.equal(routeScopes.chat[0], 'venice-catalog:choice-001');
    const copiedWorkspace = path.join(dir, 'copy-route');
    await fs.mkdir(copiedWorkspace);
    const copiedTask = await app.runtime.createTask({ objective: 'Verify copied-project model route.', workspace: copiedWorkspace, providers: routeScopes.project });
    assert.equal(copiedTask.providerId, 'venice:choice-140');
  });

  await t.test('large text attachments accept 20 MB and disclose bounded excerpts', async () => {
    const result = await ev(`(async () => {
      clearComposerAttachments();
      const accepted = await addComposerFiles([new File(['x'.repeat(3*1024*1024)], 'large.txt', {type:'text/plain'})]);
      const outgoing = composeOutgoingMessage('Review the attachment.');
      const meta = composerFileAttachments[0]?.meta;
      const over = await addComposerFiles([new File([new Uint8Array(20*1024*1024+1)], 'over.txt')]);
      const boundary = await addComposerFiles([new File(['y'.repeat(20*1024*1024)], 'boundary.txt')]);
      const result = {accepted,over,boundary,meta,length:outgoing.length,excerpt:outgoing.includes('remaining file content not included'),count:composerFileAttachments.length};
      clearComposerAttachments(); return result;
    })()`);
    assert.equal(result.accepted, 1); assert.equal(result.over, 0); assert.equal(result.boundary, 1);
    assert.match(result.meta, /3.0 MB.*excerpt/); assert.equal(result.excerpt, true); assert.ok(result.length <= 495000);
    assert.equal(result.count, 2);
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\nstream\nBT (Large PDF fixture) Tj ET\nendstream\n'), Buffer.alloc(7*1024*1024, 32)]);
    const response = await fetch(base + '/api/attachments/extract', { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify({name:'large.pdf',dataBase64:pdf.toString('base64')}) });
    assert.equal(response.status, 200);
    assert.match((await response.json()).text, /Large PDF fixture/);
    const rejected = await fetch(base + '/api/attachments/extract', { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify({dataBase64:Buffer.alloc(20*1024*1024+1,32).toString('base64')}) });
    assert.equal(rejected.status, 413);
  });

  await t.test('live draft copy acknowledges the asynchronous clipboard result', async () => {
    const result = await ev(`(async () => {
      let copied;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied = text; } } });
      try {
        openLiveDraftDock({ name: 'repo.write', preview: 'Fixture draft' });
        const button = document.querySelector('[data-draft-copy]');
        button.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        return [copied, button.textContent];
      } finally {
        delete navigator.clipboard;
        closeArtifactDock();
      }
    })()`);
    assert.deepEqual(result, ['Fixture draft', 'Copied']);
  });

  await t.test('preview tabs switch, close and clear when leaving the chat', async () => {
    await ev('document.querySelectorAll("dialog[open]").forEach(d => d.close())');
    await ev(`openLivePreview({html:'<!doctype html><h1>First build</h1>',title:'first.html',artifactKey:'first'})`);
    await ev(`openLivePreview({html:'<!doctype html><h1>Second build</h1>',title:'second.html',artifactKey:'second'})`);
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 2);
    await pool.act(sid, { action: 'click', selector: '[data-preview-tab="first"]' }, { privacy: { localOnly: false } });
    for(let i=0;i<100 && await ev('artifactDockState.key') !== 'first';i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(await ev('artifactDockState.key'), 'first');
    assert.equal(await ev('document.querySelectorAll("#artifact-dock iframe").length'), 1);
    assert.equal(await ev('document.querySelector(".artifact-iframe").getAttribute("sandbox")'), 'allow-scripts allow-pointer-lock');
    await pool.act(sid, { action: 'click', selector: '[data-preview-tab-close="first"]' }, { privacy: { localOnly: false } });
    for(let i=0;i<100 && await ev('artifactDockState.key') !== 'second';i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(await ev('artifactDockState.key'), 'second');
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 1);
    await ev(`(async () => { for(let i=0;i<10;i++) await openLivePreview({html:'<!doctype html><h1>Bounded preview '+i+'</h1>',title:'build-'+i+'.html',artifactKey:'bounded-'+i}); })()`);
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 8);
    assert.equal(await ev('document.querySelectorAll("#artifact-dock iframe").length'), 1);
    await ev('newConversation()');
    await ev(`openLivePreview({html:'<!doctype html><h1>New chat</h1>',title:'new.html',artifactKey:'new'})`);
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 1);
    await ev('closeArtifactDock()');
    assert.deepEqual(await ev('__uiErrors'), []);
  });
});
