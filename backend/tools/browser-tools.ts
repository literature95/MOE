// browser_* 通用网页操作工具组：让模型在内置浏览器当前页面上执行操作。
// 依赖反向 IPC 通道（browser-exec.ts → 主进程 executeJavaScript）。
import { type ToolDef } from './workspace'
import { execInBrowser } from '../browser-exec'

// 可交互元素选择器（与 browser_list 的返回一致）
const EL_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="button"]',
].join(',')

// 返回一个 JS 表达式字符串：求值为当前页可见的可交互元素数组
function findElsExpr(): string {
  return `(function(){var sel='${EL_SELECTOR}';var els=Array.from(document.querySelectorAll(sel));var vis=function(el){var r=el.getBoundingClientRect();var s=getComputedStyle(el);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none'&&s.disabled!=='disabled';};return els.filter(vis);})()`
}

// 在注入的 JS 里根据 target(数字下标 或 文本) 定位元素
function resolveTargetExpr(varName: string, target: string | number): string {
  if (typeof target === 'number') {
    return `var target=${JSON.stringify(target)};var el=(typeof target==='number'?${varName}[target]:null);`
  }
  const t = String(target).trim()
  return (
    `var target=${JSON.stringify(t)};var el=null;` +
    `if(typeof target==='string'){el=(${varName}&&(${varName}.find(function(e){return (e.textContent||'').trim()===target;})||${varName}.find(function(e){return (e.textContent||'').indexOf(target)>=0;})))||null;}`
  )
}

// ===== 工具定义 =====

export const browserListTool: ToolDef = {
  name: 'browser_list',
  description:
    '列出内置浏览器当前页面的可交互元素（按钮/链接/输入框/富文本编辑区等），每条带编号(index)、标签、可见文本、是否可编辑。' +
    '先用它分析页面结构，后续 browser_click / browser_input 用这些编号或文本定位元素。',
  parameters: {
    type: 'object',
    properties: {
      max: { type: 'number', description: '最多返回条数，默认 80' },
    },
  },
  category: 'web',
  planSafe: true,
  isReadOnly: () => true,
  async invoke(args) {
    const max = Math.min((args.max as number) ?? 80, 200)
    const code =
      `(function(){var els=${findElsExpr()};var out=[];els.slice(0,${max}).forEach(function(el,i){out.push({` +
      `index:${'i'},tag:el.tagName.toLowerCase(),role:el.getAttribute('role')||'',` +
      `editable:el.isContentEditable||el.tagName==='TEXTAREA'||el.tagName==='INPUT'||el.tagName==='SELECT',` +
      `text:(el.textContent||'').trim().slice(0,80)});});return out;})()`
    const data = (await execInBrowser(code)) as unknown
    if (!Array.isArray(data)) return `解析结果失败：${String(data)}`
    return `当前页面可交互元素（${data.length} 个）：\n` + data
      .map(
        (e, i) =>
          `${i}. [${e.tag}${e.role ? '/' + e.role : ''}]${e.editable ? ' 可输入' : ' 可点击'} 文本: "${e.text || '(无)'}"`
      )
      .join('\n')
  },
}

export const browserClickTool: ToolDef = {
  name: 'browser_click',
  description:
    '在内置浏览器当前页面点击一个元素。用 browser_list 返回的编号(index)或可见文本(text)定位。' +
    '适合点击按钮/链接/选项卡等。',
  parameters: {
    type: 'object',
    properties: {
      index: { type: 'number', description: 'browser_list 返回的编号（与 text 二选一）' },
      text: { type: 'string', description: '元素的可见文本（与 index 二选一）' },
    },
  },
  category: 'web',
  planSafe: true,
  isReadOnly: () => true,
  async invoke(args) {
    if (args.index === undefined && !args.text) throw new Error('index 或 text 至少提供一个')
    const target = args.index !== undefined ? Number(args.index) : String(args.text)
    const code =
      `(function(){var els=${findElsExpr()};${resolveTargetExpr('els', target)}` +
      `if(!el){return {ok:false,error:'未找到目标元素(检查编号或文本)'};}` +
      `try{el.scrollIntoView({block:'center'});el.click();return {ok:true,tag:el.tagName,text:(el.textContent||'').trim().slice(0,50)};}catch(err){return {ok:false,error:String(err&&err.message||err)};}})()`
    const data = (await execInBrowser(code)) as { ok?: boolean; error?: string; tag?: string; text?: string }
    if (data && data.ok === false) throw new Error(data.error || '点击失败')
    return `已点击[${data?.tag}] "${data?.text || ''}"`
  },
}

export const browserInputTool: ToolDef = {
  name: 'browser_input',
  description:
    '在内置浏览器当前页面往一个输入框/富文本编辑区写入文字。用 browser_list 返回的编号(index)或文本(text)定位。' +
    '支持 input/textarea 和 contenteditable 富文本编辑器（如小说正文编辑框）。',
  parameters: {
    type: 'object',
    properties: {
      index: { type: 'number', description: 'browser_list 返回的编号（与 text 二选一）' },
      text: { type: 'string', description: '元素的可见文本（与 index 二选一）' },
      value: { type: 'string', description: '要写入的文字内容（必填）' },
    },
    required: ['value'],
  },
  category: 'web',
  planSafe: true,
  isReadOnly: () => true,
  async invoke(args) {
    if (args.index === undefined && !args.text) throw new Error('index 或 text 至少提供一个')
    const target = args.index !== undefined ? Number(args.index) : String(args.text)
    const value = String(args.value ?? '')
    const code =
      `(function(){var els=${findElsExpr()};${resolveTargetExpr('els', target)}` +
      `if(!el){return {ok:false,error:'未找到目标输入框'};}` +
      `var text=${JSON.stringify(value)};try{` +
      `el.scrollIntoView({block:'center'});el.focus();` +
      `if(el.isContentEditable){el.textContent=text;el.dispatchEvent(new InputEvent('input',{bubbles:true,data:text}));el.dispatchEvent(new Event('change',{bubbles:true}));}` +
      `else if(el.tagName==='INPUT'||el.tagName==='TEXTAREA'){` +
      `var proto=(el.tagName==='INPUT'?window.HTMLInputElement.prototype:window.HTMLTextAreaElement.prototype);` +
      `var setter=Object.getOwnPropertyDescriptor(proto,'value');` +
      `if(setter&&setter.set){setter.set.call(el,text);}else{el.value=text;}` +
      `el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}` +
      `return {ok:true,len:text.length};}catch(err){return {ok:false,error:String(err&&err.message||err)};}})()`
    const data = (await execInBrowser(code)) as { ok?: boolean; error?: string; len?: number }
    if (data && data.ok === false) throw new Error(data.error || '写入失败')
    return `已写入 ${data?.len ?? 0} 字`
  },
}

export const browserScrollTool: ToolDef = {
  name: 'browser_scroll',
  description:
    '在内置浏览器当前页面滚动。direction 支持 up/down/top/bottom，或按 index 滚动到指定元素。',
  parameters: {
    type: 'object',
    properties: {
      direction: {
        type: 'string',
        enum: ['up', 'down', 'top', 'bottom'],
        description: '滚动方向（与 index 二选一）',
      },
      distance: { type: 'number', description: '滚动距离(px)，方向为 up/down 时可选，默认 800' },
      index: { type: 'number', description: '滚动到 browser_list 的某个编号元素（与 direction 二选一）' },
    },
  },
  category: 'web',
  planSafe: true,
  isReadOnly: () => true,
  async invoke(args) {
    const dir = String(args.direction || '')
    if (args.index === undefined && !dir) throw new Error('direction 或 index 至少提供一个')
    const dist = (args.distance as number) ?? 800
    let code: string
    if (args.index !== undefined) {
      const idx = Number(args.index)
      code =
        `(function(){var els=${findElsExpr()};var el=els[${idx}];if(!el){return {ok:false,error:'未找到元素'};}` +
        `el.scrollIntoView({block:'center',behavior:'smooth'});return {ok:true};})()`
    } else {
      const top = dir === 'up' ? -Math.abs(dist) : dir === 'down' ? Math.abs(dist) : dir === 'top' ? 0 : 999999
      code = `(function(){window.scrollTo({top:${top},behavior:'smooth'});return {ok:true};})()`
    }
    const data = (await execInBrowser(code)) as { ok?: boolean; error?: string }
    if (data && data.ok === false) throw new Error(data.error || '滚动失败')
    return dir === 'top' ? '已滚动到顶部' : dir === 'bottom' ? '已滚动到底部' : `已滚动（direction=${dir || '元素'}）`
  },
}

export const browserExecTool: ToolDef = {
  name: 'browser_exec',
  description:
    '在内置浏览器当前页面执行任意 JavaScript 代码，返回结果（保留原始值）。' +
    '用于上述工具覆盖不到的灵活操作。代码在页面隔离上下文里运行，只影响当前网页。',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '要执行的 JavaScript 代码（必填）' },
    },
    required: ['code'],
  },
  category: 'web',
  planSafe: true,
  isReadOnly: () => true,
  async invoke(args) {
    const code = String(args.code || '')
    if (!code.trim()) throw new Error('code is required')
    const data = await execInBrowser(code)
    if (typeof data === 'string') return data
    if (data === undefined) return '(无返回值)'
    try {
      return JSON.stringify(data, null, 2)
    } catch {
      return String(data)
    }
  },
}