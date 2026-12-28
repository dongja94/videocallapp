// 웹 페이지에 PC 앱 기능을 window.desktop 으로 열어 준다 (contextIsolation, sandbox)
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  /** Begent 계정(SSO) 로그인 화면을 창 안에서 열 수 있다 (1.0.1 부터) */
  ssoInApp: true,
  /** 페이지 준비 완료 (대기 중인 링크를 받는다) */
  ready: () => ipcRenderer.send('renderer-ready'),
  showWindow: () => ipcRenderer.send('show-window'),
  /** 안 읽은 메시지 수 -> 트레이 툴팁, 작업 표시줄 배지 */
  setUnread: (n) => ipcRenderer.send('set-unread', Number(n) || 0),
  /** 전화 수신 중: 창을 맨 앞에 띄우고 깜빡인다 */
  setRinging: (on) => ipcRenderer.send('set-ringing', !!on),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSetting: (key, value) => ipcRenderer.invoke('set-setting', String(key), !!value),
  /** videocall:// 링크로 앱이 열렸을 때 */
  onOpenLink: (cb) => {
    ipcRenderer.on('open-link', (_e, url) => cb(String(url)));
  },
  /** 화면 공유 대상 고르기: cb(sources) 가 고른 source id(또는 null)를 돌려준다 */
  onPickSource: (cb) => {
    ipcRenderer.on('pick-source', async (_e, id, sources) => {
      let result = null;
      try {
        result = await cb(sources);
      } catch {}
      ipcRenderer.send('pick-source-result', id, result);
    });
  },
  /** 안내 페이지에서 다시 연결 */
  retry: () => ipcRenderer.send('retry'),
});
