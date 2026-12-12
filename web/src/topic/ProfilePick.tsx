import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type { Chat, Effort, ModelsConfig, ProfileInfo } from '../../../src/api/types.js';
import { client } from '../lib.js';

const GENERIC = 'generic';

export function useProfiles(): ProfileInfo[] | undefined {
  const [profiles, setProfiles] = useState<ProfileInfo[]>();
  useEffect(() => {
    let live = true;
    client.profiles().then(
      (list) => live && setProfiles(list),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return profiles;
}

const listed = (value: 'all' | string[] | undefined) => (value === undefined ? '?' : value === 'all' ? 'any profile' : value.join(', ') || 'none');
const writes = (scope: ProfileInfo['writeScope']) => (scope === 'work_dir' ? 'the work folder only' : scope === 'any' ? 'anywhere hos allows' : '?');
const skillCount = (p: ProfileInfo) => (p.skills === null ? 'every skill' : `${p.skills} skills`);

function SkillDiff({ from, to }: { from: ProfileInfo | undefined; to: ProfileInfo }) {
  const a = from?.skillNames;
  const b = to.skillNames;
  if (b === undefined || !from) return <>{skillCount(to)}</>;
  if (b === null) return <>{from.skills === null ? 'every skill (same)' : <><span className="from">{skillCount(from)} →</span> every skill</>}</>;
  const added = a ? b.filter((s) => !a.includes(s)) : b;
  const removed = a ? a.filter((s) => !b.includes(s)) : [];
  return (
    <>
      <span className="from">{a ? `${a.length} →` : 'every skill →'}</span> {b.length} skills{a ? ` (+${added.length} −${removed.length})` : ''}
      <span className="profile-skills">
        {added.map((s) => (
          <span key={s} className="add">
            +{s}
          </span>
        ))}
        {removed.map((s) => (
          <span key={s} className="rem">
            {s}
          </span>
        ))}
      </span>
    </>
  );
}

function Row({ label, from, to }: { label: string; from: string | undefined; to: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{from === undefined || from === to ? <>{to} <span className="from">(same)</span></> : <><span className="from">{from} →</span> {to}</>}</dd>
    </>
  );
}

export function ProfileSwitchSheet({
  from,
  fromId,
  to,
  agent,
  model,
  working,
  busy,
  onSwitch,
  onCancel,
}: {
  from: ProfileInfo | undefined;
  fromId: string;
  to: ProfileInfo;
  agent: string;
  model: string;
  working: boolean;
  busy: boolean;
  onSwitch: (when: 'now' | 'after_turn') => void;
  onCancel: () => void;
}) {
  const name = (id: string, color: string | null | undefined): ReactNode => <b style={color ? { color } : undefined}>{id}</b>;
  const toModel = to.defaults.models[agent];
  return (
    <div className="profile-sheet" role="dialog" aria-label={`Switch this chat to ${to.id}`}>
      <h4>
        Switch this chat from {name(fromId, from?.color)} to {name(to.id, to.color)}?
      </h4>
      <dl>
        <dt>Instructions</dt>
        <dd>{to.id === GENERIC ? 'no extra instructions' : `profiles/${to.id}/PROFILE.md plus its SOUL, USER, MEMORY and RULES`}</dd>
        <dt>Skills</dt>
        <dd>
          <SkillDiff from={from} to={to} />
        </dd>
        <Row label="Can start chats" from={from && listed(from.canStart)} to={listed(to.canStart)} />
        <Row label="May write" from={from && writes(from.writeScope)} to={writes(to.writeScope)} />
        <Row label="Hidden hos tools" from={from && String(from.hiddenTools ?? '?')} to={String(to.hiddenTools ?? '?')} />
        <Row label="Turn context" from={from && (from.turnContext?.join(', ') || 'none')} to={to.turnContext?.join(', ') || 'none'} />
        <Row label="Context refresh" from={from && (from.contextRefresh ? 'on' : 'off')} to={to.contextRefresh ? 'on' : 'off'} />
        <Row label="Handoff skill" from={from && (from.handoffSkill ?? '?')} to={to.handoffSkill ?? '?'} />
        <dt>Model</dt>
        <dd>
          stays {model}
          {toModel?.model && <span className="from"> ({to.id}’s default is {toModel.model}{toModel.effort ? ` · ${toModel.effort}` : ''})</span>}
        </dd>
        <dt>Kept</dt>
        <dd>the conversation, the topic, its tasks, workspaces and locks</dd>
      </dl>
      <div className="profile-sheet-acts">
        {working ? (
          <>
            <button type="button" className="btn go" disabled={busy} onClick={() => onSwitch('after_turn')}>
              Switch after this turn
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => onSwitch('now')}>
              Stop and switch now
            </button>
          </>
        ) : (
          <button type="button" className="btn go" disabled={busy} onClick={() => onSwitch('now')}>
            Switch now
          </button>
        )}
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// Fetched on every open, never cached, so a profile file removed from the brain drops out of the chip.
export function useProfilePick(remembered?: string) {
  const [profiles, setProfiles] = useState<ProfileInfo[]>();
  const [picked, setPicked] = useState<string>();
  useEffect(() => {
    let live = true;
    client.profiles().then(
      (list) => live && setProfiles(list),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const offered = profiles?.filter((p) => p.picker);
  const profile = [picked, remembered].find((id) => offered?.some((p) => p.id === id)) ?? GENERIC;
  const picker =
    offered && offered.length > 1
      ? { label: 'Profile', value: profile, shown: profile, options: offered.map((p) => ({ value: p.id, label: p.id })), onPick: setPicked }
      : null;
  const info = profiles?.find((p) => p.id === profile);
  return { profile, picker, pick: profile === GENERIC ? {} : { profile }, defaults: info?.defaults };
}

export function lastProfile(chats: Iterable<Chat>, topicId: string): string | undefined {
  return [...chats].filter((c) => c.topicId === topicId && c.createdBy === 'human').sort((a, b) => b.createdAt - a.createdAt)[0]?.profile;
}

export function profileDefaults(
  defaults: ProfileInfo['defaults'] | undefined,
  harness: string | undefined,
  models: ModelsConfig | undefined,
): { model: string | undefined; effort: Effort | undefined } {
  const own = harness ? defaults?.models[harness] : undefined;
  const model = own?.model && models?.list.some((m) => m.id === own.model) ? own.model : models?.default;
  return { model, effort: own?.effort ?? models?.effort };
}

export function useProfileColors(): Record<string, string> {
  const [colors, setColors] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    client.profiles().then(
      (list) => live && setColors(Object.fromEntries(list.flatMap((p) => (p.color ? [[p.id, p.color]] : [])))),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return colors;
}

export function profileStyle(color: string | undefined): { className: string; style?: CSSProperties } {
  return color ? { className: ' profiled', style: { '--profile': color } as CSSProperties } : { className: '' };
}

export function useContextRefresh(profileId: string): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    client.profiles().then(
      (list) => live && setOn(list.some((p) => p.id === profileId && p.contextRefresh)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [profileId]);
  return on;
}
