//! WebKitGTK 先询问导航，再决定是否下载。只有响应处理器就绪后才接受同源 blob。
//! 响应只允许转为 JSON 下载，不允许渲染为页面。实际文件名和目标仍由下载回调检查。
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{Url, WebviewWindow};
use webkit2gtk::{
    glib::prelude::Cast, PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision,
    ResponsePolicyDecisionExt, URIRequestExt, URIResponseExt, WebViewExt,
};

#[derive(Clone, Default)]
pub(super) struct Interceptor(Arc<AtomicBool>);

impl Interceptor {
    pub(super) fn allows(&self, target: &Url, origin: &str) -> bool {
        self.0.load(Ordering::Acquire)
            && target.scheme() == "blob"
            && target.origin().ascii_serialization() == origin
    }

    pub(super) fn attach(self, window: &WebviewWindow) -> tauri::Result<()> {
        window.with_webview(move |platform| {
            platform.inner().connect_decide_policy(|_, decision, kind| {
                if kind != PolicyDecisionType::Response {
                    return false;
                }
                let Some(policy) = decision.downcast_ref::<ResponsePolicyDecision>() else {
                    return false;
                };
                let url = policy.request().and_then(|request| request.uri());
                if !url.is_some_and(|value| value.starts_with("blob:")) {
                    return false;
                }
                let mime = policy.response().and_then(|response| response.mime_type());
                if mime.as_deref() == Some("application/json") {
                    decision.download();
                } else {
                    decision.ignore();
                }
                true
            });
            self.0.store(true, Ordering::Release);
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_ready_local_window_can_forward_a_same_origin_blob() {
        let guard = Interceptor::default();
        let origin = "http://127.0.0.1:9101";
        let local = Url::parse("blob:http://127.0.0.1:9101/export").unwrap();
        assert!(!guard.allows(&local, origin));
        guard.0.store(true, Ordering::Release);
        assert!(guard.allows(&local, origin));
        for target in [
            "blob:http://127.0.0.1:9102/export",
            "blob:null/id",
            "data:text/plain,no",
            origin,
        ] {
            assert!(!guard.allows(&Url::parse(target).unwrap(), origin));
        }
    }
}
