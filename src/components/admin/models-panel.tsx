"use client";

import { useMemo, useState } from "react";
import { RefreshCw, Save } from "lucide-react";

import type { AppModelSettings } from "@/lib/app-settings";

import { AdminCard, AdminButton, StatusLine, adminFetch } from "./admin-ui";
import { ModelSelect } from "./model-select";

const MODEL_FIELDS: Array<{
  key: keyof AppModelSettings;
  env: string;
  label: string;
  description: string;
  required: boolean;
  placeholder: string;
}> = [
  {
    key: "default",
    env: "DEFAULT_MODEL",
    label: "Default model",
    description: "Preselected for every new chat and task.",
    required: true,
    placeholder: "provider:model-id",
  },
  {
    key: "title",
    env: "TITLE_MODEL",
    label: "Title model",
    description: "Generates chat titles in the sidebar.",
    required: true,
    placeholder: "provider:model-id",
  },
  {
    key: "taskTitle",
    env: "TASK_TITLE_MODEL",
    label: "Task title model",
    description: "Email subject line for tasks. Empty = use the title model.",
    required: false,
    placeholder: "falls back to the title model",
  },
  {
    key: "agentVision",
    env: "AGENT_VISION_MODEL",
    label: "Agent vision model",
    description: "Preferred model for image + video analysis. Empty = use the session model.",
    required: false,
    placeholder: "falls back to the session model",
  },
  {
    key: "agentVisionFallback",
    env: "AGENT_VISION_FALLBACK_MODEL",
    label: "Vision fallback model",
    description: "Retried after a vision refusal or empty response.",
    required: false,
    placeholder: "optional",
  },
  {
    key: "matrix",
    env: "MATRIX_MODEL",
    label: "Matrix model",
    description: "Model used for Matrix runs. Empty = use the default model.",
    required: false,
    placeholder: "falls back to the default model",
  },
];

export function ModelsPanel({
  models,
  registrationEnabled,
  onSaved,
}: {
  models: AppModelSettings;
  registrationEnabled: boolean;
  onSaved: (next: { models: AppModelSettings; registrationEnabled: boolean }) => void;
}) {
  const [draft, setDraft] = useState<AppModelSettings>(models);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(models), [draft, models]);

  const update = (key: keyof AppModelSettings, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setError(null);
    setNotice(null);
  };

  const save = async () => {
    if (!draft.default.trim() || !draft.title.trim()) {
      setError("The default and title models are required.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await adminFetch<{ models: AppModelSettings; registrationEnabled: boolean }>(
        "/api/admin/settings",
        {
          method: "PUT",
          body: JSON.stringify({ registrationEnabled, models: draft }),
        },
      );
      onSaved({ models: result.models, registrationEnabled: result.registrationEnabled });
      setDraft(result.models);
      setNotice("Models saved. New chats and agent runs use them immediately.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save models.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <AdminCard
      title="Models"
      description="Model ids are saved to data/settings.json and hot-applied. Use the search to pick a model or type an id manually."
      actions={
        <>
          <AdminButton onClick={() => setDraft(models)} disabled={!dirty || saving}>
            <RefreshCw className="h-3.5 w-3.5" /> Reset
          </AdminButton>
          <AdminButton variant="primary" onClick={() => void save()} disabled={!dirty || saving}>
            <Save className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save models"}
          </AdminButton>
        </>
      }
    >
      <div className="space-y-4">
        {MODEL_FIELDS.map((field) => (
          <div key={field.key} className="grid gap-1.5 border-b border-line pb-4 last:border-b-0 last:pb-0">
            <div className="flex flex-wrap items-baseline justify-between gap-1">
              <label
                htmlFor={`model-${field.key}`}
                className="font-display text-xs font-semibold text-slate-200"
              >
                {field.label}
                {field.required && <span className="ml-1 text-danger">*</span>}
              </label>
              <code className="font-mono text-[9px] uppercase tracking-wide text-slate-600">
                {field.env}
              </code>
            </div>
            <p className="text-[11px] text-slate-500">{field.description}</p>
            <ModelSelect
              id={`model-${field.key}`}
              value={draft[field.key]}
              onChange={(next) => update(field.key, next)}
              placeholder={field.placeholder}
            />
          </div>
        ))}

        {error && <StatusLine tone="error">{error}</StatusLine>}
        {notice && <StatusLine tone="ok">{notice}</StatusLine>}
        {dirty && !error && (
          <p className="font-mono text-[10px] text-warn">Unsaved model changes.</p>
        )}
      </div>
    </AdminCard>
  );
}
