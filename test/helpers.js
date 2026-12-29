import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../src/config.js'

export async function temporaryWorkspace(prefix = 'dsh-project-docs-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

export function testConfig(root, overrides = {}) {
  return resolveConfig({
    outputDir: path.join(root, 'notes'),
    dataDir: path.join(root, 'data'),
    maxRetries: 1,
    ...overrides,
  }, {}, root)
}

export function transcript(turn, endSeq, request, finalText, extras = {}) {
  return {
    version: 1,
    turn,
    startSeq: endSeq - 6,
    endSeq,
    at: Date.UTC(2026, 11, 29, 8, turn),
    requests: [{ seq: endSeq - 5, time: 0, text: request }],
    assistantTexts: [{ seq: endSeq - 1, time: 0, text: finalText }],
    tools: extras.tools ?? [{ name: 'apply_patch', count: 1 }],
    files: extras.files ?? [{ path: 'src/app.js', change: '修改' }],
    modelSources: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    finalText,
    hasVisibleContent: true,
  }
}

export function jobFor(sessionId, turn, endSeq, request, finalText, extras = {}) {
  return {
    sessionId,
    turn,
    endSeq,
    at: Date.UTC(2026, 11, 29, 8, turn),
    createdAt: Date.UTC(2026, 11, 29, 7, 0),
    cwd: extras.cwd ?? 'D:\\demo\\project',
    sessionTitle: extras.sessionTitle ?? '会话标题',
    route: 'route' in extras ? extras.route : { provider: 'deepseek-account', model: 'deepseek-flash' },
    transcript: transcript(turn, endSeq, request, finalText, extras),
  }
}

export function documentResult(document, turn = {}) {
  return { document, turn }
}

export function validDocument(overrides = {}) {
  return {
    title: '会话项目文档',
    summary: '建立并验证了示例项目的第一版能力。',
    knowledge: [{
      topic: '事件驱动',
      detail: '通过持久化事件驱动增量投影，保证状态可重放。',
      evidence: '第一轮讨论了 session/event 与 turn/end 的用途。',
    }],
    completed: [{
      item: '完成第一版实现',
      evidence: '助手交付了实现并记录了测试命令。',
    }],
    decisions: [{
      decision: '每会话一份文档',
      reason: '保证文档与会话一一对应。',
    }],
    openItems: [{
      item: '尚未在真实 DSH 中验证',
      nextStep: '安装插件后进行端到端测试。',
    }],
    files: [{ path: 'src/app.js', change: '修改' }],
    ...overrides,
  }
}
