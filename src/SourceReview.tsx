import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { SourceRef, transferSchema } from "../shared/contracts";
import { api, openResolvedExternal, shortDate } from "./client";
import { assetUrl } from "./markdown";
import { Modal } from "./Panels";

type Packet = typeof transferSchema._output;
type Review = {
  status: string;
  reason: string;
  stamp: string;
  canReview: boolean;
  baseline?: Packet;
  packet?: Packet;
  ref?: SourceRef;
  block: string;
  assetHash?: string;
  previous?: { packet?: Packet; evidence?: { block?: string }; time: string };
  confirmedAt?: string;
};
type Opened = { url: string; ticket: string; info: Review };

export function SourceReview({
  id,
  hash,
  dirty,
}: {
  id: string;
  hash: string;
  dirty: boolean;
}) {
  const [info, setInfo] = useState<Review>();
  const [visible, show] = useState(false);
  const [ticket, setTicket] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setTicket("");
    setError("");
    if (!dirty)
      void api<Review>(
        "GET",
        "/paperdesk/review?sourceId=" + encodeURIComponent(id),
      )
        .then((value) => {
          if (active) setInfo(value);
        })
        .catch((e) => {
          if (active) setError(e.message);
        });
    return () => {
      active = false;
    };
  }, [id, hash, dirty, visible]);
  const begin = async () => {
    setBusy(true);
    setTicket("");
    setError("");
    let opened: Opened | undefined;
    try {
      await openResolvedExternal(async () => {
        const result = await api<Opened>("POST", "/paperdesk/review/open", {
          sourceId: id,
        });
        opened = result;
        return result.url;
      });
      if (opened) {
        setInfo({ ...info, ...opened.info });
        setTicket(opened.ticket);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      const latest = await api<Review>("POST", "/paperdesk/review/confirm", {
        sourceId: id,
        ticket,
        confirmed: true,
      });
      setInfo({ ...info, ...latest, confirmedAt: new Date().toISOString() });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setTicket("");
    }
  };
  const label =
    info?.status === "valid"
      ? "校验通过"
      : info?.status === "reviewed"
        ? "已人工核对"
        : "核对来源";
  const source = info?.ref?.paperdesk;
  return (
    <>
      <button
        type="button"
        disabled={dirty}
        className="meta-pill meta-link"
        onClick={() => show(true)}
        title={dirty ? "请先保存笔记" : info?.reason}
      >
        {label}
      </button>
      {visible &&
        createPortal(
          <Modal
            title="核对 XiReader 来源"
            onClose={() => !busy && show(false)}
          >
            <div className="paperdesk-review">
              {error && <p role="alert">{error}</p>}
              {info && (
                <>
                  <p role="status">
                    <strong>{info.reason}</strong>
                    {info.status === "reviewed" &&
                      info.confirmedAt &&
                      " · " + shortDate(info.confirmedAt)}
                  </p>
                  {source && (
                    <p>
                      {source.title} · PDF 第 {source.page} 页
                    </p>
                  )}
                  <h3>接收时的引文</h3>
                  <pre>{info.baseline?.source.quote || "无文字摘录"}</pre>
                  <h3>当前交换包的引文</h3>
                  <pre>{info.packet?.source.quote || "无可用文字摘录"}</pre>
                  {info.previous && (
                    <>
                      <h3>曾发现的差异 · {shortDate(info.previous.time)}</h3>
                      <pre>
                        {info.previous.packet?.source.quote}
                        {"\n"}
                        {info.previous.packet?.comment}
                        {"\n"}
                        {info.previous.evidence?.block}
                      </pre>
                    </>
                  )}
                  {info.assetHash &&
                    info.ref?.assetPath &&
                    info.ref.mime === "image/png" && (
                      <img
                        src={assetUrl(info.ref.assetPath)}
                        alt="当前收藏的 XiReader 选区"
                      />
                    )}
                  <h3>当前笔记的来源段落</h3>
                  <pre>{info.block || "未找到来源段落"}</pre>
                  {source?.quote !== info.baseline?.source.quote && (
                    <>
                      <h3>当前笔记属性中的引文</h3>
                      <pre>{source?.quote}</pre>
                    </>
                  )}
                  <details
                    open={
                      info.packet?.comment !== info.baseline?.comment ||
                      !!info.assetHash
                    }
                  >
                    <summary>导出评论与附件校验值</summary>
                    <p>接收时的评论</p>
                    <pre>{info.baseline?.comment || "无"}</pre>
                    <p>当前交换包的评论</p>
                    <pre>{info.packet?.comment || "无"}</pre>
                    {info.baseline?.image && (
                      <p>
                        接收时的图片 SHA-256
                        <br />
                        {info.baseline.image.sha256}
                      </p>
                    )}
                    {info.packet?.image && (
                      <p>
                        交换包的图片 SHA-256
                        <br />
                        {info.packet.image.sha256}
                      </p>
                    )}
                    {info.assetHash && (
                      <p>
                        收藏图片 SHA-256
                        <br />
                        {info.assetHash}
                      </p>
                    )}
                  </details>
                  {info.canReview && (
                    <p>
                      请对照原页核实要使用的引文和图片。确认只对当前证据生效，保留原有差异和个人评论，不会改写笔记。
                    </p>
                  )}
                  {info.canReview && (
                    <div className="paperdesk-review-actions">
                      <button
                        className="secondary"
                        disabled={busy || dirty}
                        onClick={() => void begin()}
                      >
                        打开 XiReader 原页
                      </button>
                      {ticket && (
                        <button
                          className="primary"
                          disabled={busy || dirty}
                          onClick={() => void confirm()}
                        >
                          我已核对原页，确认当前证据
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </Modal>,
          document.body,
        )}
    </>
  );
}
