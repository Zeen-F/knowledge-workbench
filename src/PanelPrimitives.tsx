import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { diffLines } from "diff";
import type { Job } from "../shared/contracts";
import { researchChecks } from "../shared/research-checks";

export function Modal({
  title,
  children,
  onClose,
  wide = false,
  fallbackFocus,
  initialFocus,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  fallbackFocus?: () => void;
  initialFocus?: string;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    panel.current
      ?.querySelector<HTMLElement>(
        initialFocus || "input,textarea,select,button",
      )
      ?.focus();
    return () => {
      if (
        previous?.isConnected &&
        previous !== document.body &&
        !previous.matches(":disabled")
      )
        previous.focus();
      else fallbackFocus?.();
    };
  }, []);
  // A restored/deleted row may remove the focused button while the dialog
  // stays open. Keep Escape and keyboard navigation inside the dialog.
  useEffect(() => {
    if (document.activeElement === document.body)
      panel.current
        ?.querySelector<HTMLElement>(
          "button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled)",
        )
        ?.focus();
  });
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
        if (e.key === "Tab") {
          const all = [
            ...(panel.current?.querySelectorAll<HTMLElement>(
              'button:not(:disabled),input,textarea,select,[tabindex="0"]',
            ) || []),
          ];
          const first = all[0],
            last = all.at(-1);
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      <section
        ref={panel}
        className={`modal ${wide ? "wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header>
          <h2>{title}</h2>
          <button className="icon" aria-label="关闭窗口" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}
export function Diff({ before, after }: { before: string; after: string }) {
  return (
    <pre className="diff">
      {diffLines(before, after).map((part, i) => (
        <span
          key={i}
          className={part.added ? "added" : part.removed ? "removed" : ""}
        >
          {part.value}
        </span>
      ))}
    </pre>
  );
}
export type PanelCommon = {
  notify: (text: string, error?: boolean) => void;
  refresh: () => Promise<void>;
};

export function ResearchHints({
  profile,
  text,
}: {
  profile: Job["snapshot"]["researchProfile"];
  text: string;
}) {
  const checks = researchChecks(profile, text);
  if (!profile) return null;
  return (
    <div className="uncertainties research-checks">
      <strong>确定性检查提示</strong>
      <p className="muted">
        仅检查文字中的有限模式，不代表已验证科学结论或模型质量。
      </p>
      {checks.length ? (
        <ul>
          {checks.map((check, index) => (
            <li key={check.code + index}>{check.message}</li>
          ))}
        </ul>
      ) : (
        <p>未触发有限规则，仍需人工核对来源、条件与推断。</p>
      )}
    </div>
  );
}
