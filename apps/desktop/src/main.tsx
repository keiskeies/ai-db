import { createRoot } from 'react-dom/client';
import App from './App';
import { ensureLocaleCatalog, getI18nLocale } from './i18n';
import { startGlobalErrorCapture } from './lib/errorConsole';
import { useApp } from './store';
import './styles/app.css';
import './styles/industrial.css';
import './styles/dashboard.css';
import './styles/tools.css';
import './styles/home.css';

const container = document.getElementById('root');
if (!container) throw new Error('root element missing');
// docs/36 §4.1 U-4：异步错误兜底。window error/unhandledrejection 汇入共享诊断缓冲，
// 首次出现的错误再以 toast 告知（errorConsole 内部按消息去重，风暴不会刷屏）。
// 必须在首屏渲染前注册：懒加载 chunk 取不到导致的白屏正是最要抓的那类错误。
startGlobalErrorCapture({
  onUserError: (message, detail) => useApp.getState().notify('error', message, detail),
});
// 首屏文案在组件挂载时就定稿，目录必须先在内存里就位。
void ensureLocaleCatalog(getI18nLocale()).finally(() => createRoot(container).render(<App />));
