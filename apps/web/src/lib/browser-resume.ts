/** 只向已有的连接发唤醒信号。真正的重试仍由连接运行时负责。 */
export function listenForResume(resume: () => void): () => void {
  const visible = () => { if (document.visibilityState === 'visible') resume(); };
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', resume);
  document.addEventListener('visibilitychange', visible);
  return () => {
    window.removeEventListener('online', resume);
    window.removeEventListener('pageshow', resume);
    document.removeEventListener('visibilitychange', visible);
  };
}
