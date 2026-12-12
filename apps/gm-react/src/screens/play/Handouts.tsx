import { useState } from 'react';
import { kindWordFor, VAULT_OBJECT_SUBTYPE_KEY, type ContentKindWord } from '@dndtools/core';
import { Badge, EmptyState, Icon } from '../../ds';
import { T } from '../../app/screen-kit';
import { useI18n, type MessageKey } from '../../i18n';
import { Panel, PvPage, SectionHead, type LiveData } from './shared';
import { renderMarkdown } from '../../app/markdown/render';
import type { InlineRollLogger } from '../../app/markdown/RollButton';

// 5 · HANDOUTS — everything the DM has shared with this player (visible notes). Read-only.
const HANDOUT_ICON: Record<string, string> = {
	note: 'knowledge-book',
	scene: 'atlas-map',
	recap: 'campaign-scroll',
};
// RC-KNW-6.2's one kind vocabulary: a shared faction reads "Faction" here, as it does on every GM
// surface, not the storage kind "Story entry".
const HANDOUT_KIND: Record<ContentKindWord, MessageKey> = {
	note: 'kind.note',
	quest: 'kind.quest',
	faction: 'kind.faction',
	npc: 'kind.npc',
	map: 'kind.map',
	place: 'kind.place',
};
export function HandoutsSection({
	data,
	onInlineRoll,
}: {
	data: LiveData;
	/** RC-SES-2.2 — record a pressed `[[roll:...]]` in a handout as this player's own inline roll. */
	onInlineRoll?: InlineRollLogger;
}) {
	const { t } = useI18n();
	const shared = data.handouts;
	// undefined means "pick the first available item"; null is an explicit user collapse.
	// Keeping those states distinct lets live data reconcile a removed selection without making
	// the first row impossible to close.
	const [open, setOpen] = useState<string | null | undefined>(undefined);
	const openId =
		open === null ? null : shared.some((item) => item.id === open) ? open : (shared[0]?.id ?? null);
	return (
		<PvPage max={900}>
			<SectionHead
				title={t('play.handouts.title')}
				sub={t('play.handouts.sub')}
				action={
					<Badge status="neutral">{t('play.handouts.shared', { count: shared.length })}</Badge>
				}
			/>
			{shared.length === 0 ? (
				<Panel>
					<EmptyState inset illustration="knowledge-empty" description={t('play.handouts.empty')} />
				</Panel>
			) : (
				<div style={{ display: 'flex', flexDirection: 'column', gap: T.space.three }}>
					{shared.map((n) => {
						const isOpen = openId === n.id;
						return (
							<div
								key={n.id}
								style={{
									border: `1px solid ${isOpen ? T.accBd : T.bd}`,
									borderRadius: T.radius.lg,
									background: T.surf,
									boxShadow: isOpen ? T.ssm : 'none',
									overflow: 'hidden',
								}}
							>
								<button
									type="button"
									aria-expanded={isOpen}
									aria-controls={`handout-${n.id}-panel`}
									onClick={() => setOpen(isOpen ? null : n.id)}
									style={{
										width: '100%',
										display: 'flex',
										alignItems: 'center',
										gap: T.space.three,
										padding: `${T.space.three} ${T.space.four}`,
										cursor: 'pointer',
										border: 'none',
										background: 'transparent',
										textAlign: 'left',
									}}
								>
									<div
										style={{
											width: 40,
											height: 40,
											flex: '0 0 auto',
											borderRadius: T.radius.lg,
											display: 'flex',
											alignItems: 'center',
											justifyContent: 'center',
											background: T.alt,
											border: `1px solid ${T.bd}`,
										}}
									>
										<Icon name={HANDOUT_ICON[n.kind] || 'knowledge-book'} size={20} color={T.acc} />
									</div>
									<div style={{ flex: 1, minWidth: 0 }}>
										<div style={{ display: 'flex', alignItems: 'center', gap: T.space.two }}>
											<span style={{ font: `600 14px ${T.sans}`, color: T.ink }}>{n.title}</span>
											<Badge status="info">
												{t(HANDOUT_KIND[kindWordFor(n.kind, n.fields[VAULT_OBJECT_SUBTYPE_KEY])])}
											</Badge>
										</div>
										<div style={{ font: `12px ${T.sans}`, color: T.ter, marginTop: T.space.half }}>
											{t('play.handouts.updated', {
												date: new Date(n.updatedAt).toLocaleDateString(),
											})}
										</div>
									</div>
									<Icon name={isOpen ? 'chevron-up' : 'chevron-down'} size={18} color={T.ter} />
								</button>
								{isOpen && (
									<div
										id={`handout-${n.id}-panel`}
										style={{ padding: '4px 16px 18px clamp(16px, 8vw, 68px)' }}
									>
										<div
											style={{
												minWidth: 0,
												padding: `${T.space.three} ${T.space.four}`,
												borderRadius: T.radius.lg,
												background: T.alt,
												borderLeft: `3px solid ${T.acc}`,
												font: `13.5px/1.6 ${T.sans}`,
												color: T.sub,
												overflowWrap: 'anywhere',
											}}
										>
											{/* RC-KNW-1.1 — the player reads the SAME markdown pipeline the DM
											    authored in, so a shared table or callout survives the handoff
											    instead of arriving as raw `|` and `**`. No DM authority here: a
											    `[!Secret]` renders as withheld, and the core already stripped it
											    from this projection. */}
											{renderMarkdown(n.body, {
												t,
												...(onInlineRoll ? { logInlineRoll: onInlineRoll } : {}),
											})}
										</div>
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</PvPage>
	);
}
