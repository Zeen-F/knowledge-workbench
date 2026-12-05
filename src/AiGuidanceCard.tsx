import { useEffect, useState } from "react";
import type { AiGuidanceSummary } from "../shared/contracts";
import {
  researchProfileLabel,
  type ResearchProfileSnapshot,
} from "../shared/research-profiles";
import { api } from "./client";

let cachedGuidance: AiGuidanceSummary | undefined;

export function AiGuidanceCard({
  profile,
  executorLabel = "本机 CLI（只读沙箱）",
}: {
  profile?: ResearchProfileSnapshot;
  executorLabel?: string;
}) {
  const [guidance, setGuidance] = useState<AiGuidanceSummary | undefined>(
    cachedGuidance,
  );
  useEffect(() => {
    if (cachedGuidance) return;
    let active = true;
    void api<AiGuidanceSummary>("GET", "/ai/guidance")
      .then((data) => {
        cachedGuidance = data;
        if (active) setGuidance(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <details className="ai-guidance-card">
      <summary>
        <span>AI 遵循的指导方案与 AGENTS 规则</span>
        <small>
          {researchProfileLabel(profile)} · {executorLabel}
        </small>
      </summary>
      <div className="ai-guidance-body">
        <p className="muted">
          {guidance?.isolation ||
            "本机 CLI 默认以只读沙箱运行，不自动读取未授权外部全局 Skills，所有产出先进入「待审稿」。"}
        </p>
        {guidance?.bundledSkills?.length ? (
          <ul className="ai-guidance-skills">
            {guidance.bundledSkills.map((skill) => (
              <li key={skill.name}>
                <strong>{skill.name}</strong>
                <span>（{skill.scope}）</span>：{skill.description}
              </li>
            ))}
          </ul>
        ) : null}
        {profile && (
          <details className="research-profile-preview">
            <summary>
              查看当前科研配置指令 · {researchProfileLabel(profile)}
            </summary>
            <pre>{profile.instructions}</pre>
          </details>
        )}
        {guidance?.agentsGuide && (
          <details className="research-profile-preview">
            <summary>
              查看运行时 AGENTS 规则全文（{guidance.guidePath}）
            </summary>
            <pre>{guidance.agentsGuide}</pre>
          </details>
        )}
      </div>
    </details>
  );
}
