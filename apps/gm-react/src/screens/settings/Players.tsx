import { useState, type FormEvent } from 'react';
import {
	campaignNameOf,
	countCoDmActors,
	singularGrantsOnEntity,
	CHARACTER_ENTITY_TYPE,
	type CommandResult,
} from '@dndtools/core';
import { Avatar, Badge, Button, Field, IconButton, Input, Select, Toaster } from '../../ds';
import { useI18n, type MessageKey } from '../../i18n';
import { Panel, T } from '../../app/screen-kit';
import { isPlaceholderActorName, useRuntime } from '../../runtime/RuntimeContext';
import { useAuth } from '../../cloud/AuthContext';
import { isAccountApiConfigured } from '../../cloud/config';
import { coDmSeatsForPlan, useEntitlements } from '../../cloud/entitlements';
import { billingShowsPlanOffers } from '../../cloud/planOffers';
import { useCloudActions } from '../../cloud/offline';
import { errMsg } from './shared';
import { InvitesPanel } from './PlayerInvites';
/* ---- Players (REAL — the live actor roster the Core enforces visibility against) ---------------- */
const ROLE_LABEL: Record<string, MessageKey> = {
	dm: 'settings.players.role.dm',
	'co-dm': 'settings.players.role.coDm',
	player: 'settings.players.role.player',
	observer: 'settings.players.role.observer',
};
/** What each role can reach, shown under the name. */
const ROLE_REACH: Record<string, MessageKey> = {
	dm: 'settings.permissions.role.dmDesc',
	'co-dm': 'settings.permissions.role.coDmDesc',
	player: 'settings.permissions.role.playerDesc',
	observer: 'settings.permissions.role.observerDesc',
};
/** Badge tone per role — the Co-DM shares the DM's accent (elevated), players `info`, observers neutral. */
const roleBadgeTone = (role: string): 'accent' | 'info' | 'neutral' =>
	role === 'dm' || role === 'co-dm' ? 'accent' : role === 'observer' ? 'neutral' : 'info';

export function SettingsPlayers() {
	const { t } = useI18n();
	const runtime = useRuntime();
	const auth = useAuth();
	const ent = useEntitlements();
	const cloudReady = isAccountApiConfigured && auth.status === 'signed-in';
	const [inviteOpen, setInviteOpen] = useState(false);
	const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
	const actors = Object.values(runtime.state.permissions.actors) as {
		id: string;
		role: string;
		displayName: string;
	}[];
	const sorted = [...actors].sort((a, b) =>
		a.role === 'dm' ? -1 : b.role === 'dm' ? 1 : a.displayName.localeCompare(b.displayName),
	);

	// Co-DM seat entitlement — the plan's seats vs. the live co-DM headcount. The Core `assign-role`
	// command re-checks this and fails closed; the UI mirrors it so the affordance is honest.
	const coDmSeats = coDmSeatsForPlan(ent.plan);
	const coDmInUse = countCoDmActors(runtime.state.permissions);
	const dmActorId = runtime.defaultActorId;
	// The seat count is emphasised mid-sentence, so format the whole sentence and split it around
	// that value rather than freezing English word order into two fragments.
	const seatsUsed = t('settings.players.coDmSeatsUsed', { used: coDmInUse, total: coDmSeats });
	const seatsSentence = t('settings.players.coDmSeats', { seats: seatsUsed });
	const [seatsBefore, seatsAfter = ''] = seatsSentence.split(seatsUsed);

	const commitRename = () => {
		if (!renaming) return;
		const { id, draft } = renaming;
		const displayName = draft.trim();
		const before = runtime.state.permissions.actors[id]?.displayName;
		setRenaming(null);
		if (!displayName || displayName === before) return;
		void runtime
			.dispatch({
				type: 'permission.rename-actor',
				actorId: dmActorId,
				payload: { targetActorId: id, displayName },
			})
			.then((res: CommandResult) => {
				if (res.status !== 'accepted') {
					Toaster.error(res.rejection.message);
					return;
				}
				Toaster.success(t('settings.players.renamed', { name: displayName }));
			})
			.catch((e: unknown) => Toaster.error(errMsg(e, t('settings.players.renameFailed'))));
	};

	// RC-UX-6.2 — the party by name. Each name becomes a player seat through
	// `permission.add-players`, so this roster, "View as" and every player-facing surface list it at
	// once; renaming and role changes then work on it like on any joined player. Names only: the
	// Core refuses an email address, and nothing here asks for one.
	const [partyDraft, setPartyDraft] = useState('');
	const [addingParty, setAddingParty] = useState(false);
	const addParty = (event: FormEvent) => {
		event.preventDefault();
		const displayNames = partyDraft
			.split(/[,\n]/)
			.map((name) => name.trim())
			.filter(Boolean);
		if (displayNames.length === 0 || addingParty) return;
		// The Core refuses these too; saying so here names the problem in the GM's language.
		if (displayNames.some((name) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(name))) {
			Toaster.error(t('settings.players.namesOnly'));
			return;
		}
		setAddingParty(true);
		void runtime
			.dispatch({
				type: 'permission.add-players',
				actorId: dmActorId,
				payload: { displayNames },
			})
			.then((res: CommandResult) => {
				if (res.status !== 'accepted') {
					Toaster.error(res.rejection.issues?.[0]?.message ?? res.rejection.message);
					return;
				}
				setPartyDraft('');
				Toaster.success(t('settings.players.added', { count: displayNames.length }));
			})
			.catch((e: unknown) => Toaster.error(errMsg(e, t('settings.players.addFailed'))))
			.finally(() => setAddingParty(false));
	};

	// RC-UX-6.2 — an invite carries the campaign's one name. An unnamed campaign is named by its first
	// invite, through the same command as the switcher's rename, so the catalog follows it.
	const nameCampaign = (name: string) =>
		runtime
			.dispatch({ type: 'campaign.set-identity', actorId: dmActorId, payload: { name } })
			.then((res: CommandResult) => {
				if (res.status === 'accepted') return true;
				Toaster.error(res.rejection.issues?.[0]?.message ?? res.rejection.message);
				return false;
			})
			.catch((e: unknown) => {
				Toaster.error(errMsg(e, t('settings.invites.createFailed')));
				return false;
			});

	// Role assignment and the invite flow are app-api round trips. Renaming an actor is a vault
	// command and stays available offline, so its IconButton is deliberately not gated.
	const cloudActions = useCloudActions('cloud.offline.invite');
	// In a local-only build the Invite button only raises an explanatory toast, which works fine
	// with no network — so it is gated only where it would actually reach the server.
	const inviteOfflineProps = isAccountApiConfigured ? cloudActions.offlineProps : {};
	const assignRole = (
		targetActorId: string,
		role: 'co-dm' | 'player' | 'observer',
		displayName: string,
	) => {
		void runtime
			.dispatch({
				type: 'permission.assign-role',
				actorId: dmActorId,
				payload: { targetActorId, role, coDmSeatLimit: coDmSeats },
			})
			.then((res: CommandResult) => {
				if (res.status !== 'accepted') {
					Toaster.error(res.rejection.message);
					return;
				}
				Toaster.success(
					t('settings.players.roleChanged', { name: displayName, role: t(ROLE_LABEL[role]) }),
				);
			})
			.catch((e: unknown) => Toaster.error(errMsg(e, t('settings.players.roleChangeFailed'))));
	};

	return (
		<div style={{ display: 'flex', flexDirection: 'column', gap: T.space.four }}>
			<Panel
				title={t('settings.players.title')}
				action={
					<Button
						variant="primary"
						size="sm"
						icon="add"
						{...inviteOfflineProps}
						onClick={() => {
							if (cloudReady) setInviteOpen(true);
							else if (isAccountApiConfigured) auth.openAuthModal();
							else Toaster.info(t('settings.players.inviteUnavailable'));
						}}
					>
						{t('settings.players.invite')}
					</Button>
				}
			>
				<div
					style={{ font: `var(--text-sm)/1.5 ${T.sans}`, color: T.sub, marginBottom: T.space.one }}
				>
					{t('settings.players.count', { count: sorted.length })}
				</div>
				<div
					style={{ font: `var(--text-xs)/1.5 ${T.sans}`, color: T.sub, marginBottom: T.space.two }}
				>
					{coDmSeats > 0 ? (
						<>
							{seatsBefore}
							<strong style={{ color: T.ink }}>{seatsUsed}</strong>
							{seatsAfter}
						</>
					) : (
						<>
							{t('settings.players.noCoDmSeats')}
							{/* Android (Google Play) states the plan alone: no preview or plan prompt. */}
							{billingShowsPlanOffers() &&
								` ${t(
									ent.canChangePlan
										? 'settings.players.tryPlanPreview'
										: 'settings.players.planChangesUnavailable',
								)}`}
						</>
					)}
				</div>
				<div style={{ display: 'flex', flexDirection: 'column' }}>
					{sorted.map((a, i) => {
						const promotable = a.role !== 'dm';
						const characters = Object.values(runtime.state.characters.characters)
							.filter((character) =>
								singularGrantsOnEntity(
									runtime.state.permissions.grants,
									CHARACTER_ENTITY_TYPE,
									character.id,
								).some((grant) => grant.playerActorId === a.id),
							)
							.map((character) => character.name)
							.join(', ');
						const roleOptions = [
							{ value: 'player', label: t('settings.players.role.player') },
							{ value: 'observer', label: t('settings.players.role.observer') },
							{
								value: 'co-dm',
								label:
									coDmSeats > 0
										? t('settings.players.coDmOption', { used: coDmInUse, total: coDmSeats })
										: t('settings.players.coDmNoSeats'),
							},
						];
						return (
							<div
								key={a.id}
								style={{
									display: 'flex',
									alignItems: 'center',
									gap: T.space.three,
									padding: `${T.space.three} ${T.space.zero}`,
									borderTop: i ? `1px solid ${T.bd}` : 'none',
									// On a phone the role picker took the row and cut every name to "Demo Ob…";
									// it now drops below the name instead.
									flexWrap: 'wrap',
								}}
							>
								<Avatar
									name={a.displayName}
									size="sm"
									ring={a.role === 'dm' || a.role === 'co-dm' ? 'active' : undefined}
								/>
								<div style={{ flex: '1 1 160px', minWidth: 0 }}>
									{renaming?.id === a.id ? (
										<Input
											autoFocus
											value={renaming.draft}
											maxLength={60}
											aria-label={t('settings.players.renameFor', { name: a.displayName })}
											onChange={(e: { target: { value: string } }) =>
												setRenaming({ id: a.id, draft: e.target.value })
											}
											onBlur={commitRename}
											onKeyDown={(e: { key: string; preventDefault(): void }) => {
												if (e.key === 'Enter') {
													e.preventDefault();
													commitRename();
												} else if (e.key === 'Escape') {
													e.preventDefault();
													setRenaming(null);
												}
											}}
											style={{ maxWidth: 320 }}
										/>
									) : (
										<div
											style={{
												display: 'flex',
												alignItems: 'center',
												gap: T.space.oneHalf,
												minWidth: 0,
											}}
										>
											<span
												style={{
													font: `600 var(--text-sm) ${T.sans}`,
													whiteSpace: 'nowrap',
													overflow: 'hidden',
													textOverflow: 'ellipsis',
												}}
											>
												{a.displayName}
											</span>
											<IconButton
												icon="edit"
												size="sm"
												variant="ghost"
												label={t('settings.players.rename', { name: a.displayName })}
												// The 28px glyph keeps its look; the hit area meets the shared touch floor.
												style={{
													width: 'var(--touch-target-min)',
													height: 'var(--touch-target-min)',
													flex: '0 0 auto',
												}}
												onClick={() =>
													setRenaming({
														id: a.id,
														draft: isPlaceholderActorName(a.displayName) ? '' : a.displayName,
													})
												}
											/>
										</div>
									)}
									{/* The role's reach, in words; the raw actor id this line used to print is engine
									    vocabulary the person never needs (content fundamentals). */}
									<div style={{ font: `var(--text-xs)/1.5 ${T.sans}`, color: T.sub }}>
										{a.id === dmActorId && isPlaceholderActorName(a.displayName)
											? t('settings.players.yourNameHint')
											: characters
												? t('settings.players.characters', { characters })
												: ROLE_REACH[a.role]
													? t(ROLE_REACH[a.role])
													: null}
									</div>
								</div>
								{/* No presence dot here: this roster has no live session/connection state to derive one
								    from, and a role-derived "live" would be a fake claim. The role badge carries the row. */}
								{promotable ? (
									<span style={{ flex: '0 1 200px', minWidth: 150, marginLeft: 'auto' }}>
										<Select
											aria-label={t('settings.players.roleFor', { name: a.displayName })}
											value={a.role}
											// Select is not a DS Button, so the soft-disable does not swallow its
											// own change — the offline guard lives in the handler as well as on
											// the control.
											aria-disabled={cloudActions.offline || undefined}
											title={cloudActions.offlineProps.title}
											data-cloud-offline={cloudActions.offlineProps['data-cloud-offline']}
											onChange={(e: { target: { value: string } }) => {
												if (cloudActions.blocked) return;
												const next = e.target.value as 'co-dm' | 'player' | 'observer';
												if (next !== a.role) assignRole(a.id, next, a.displayName);
											}}
											options={roleOptions}
										/>
									</span>
								) : (
									<Badge status={roleBadgeTone(a.role)}>
										{ROLE_LABEL[a.role] ? t(ROLE_LABEL[a.role]) : a.role}
									</Badge>
								)}
							</div>
						);
					})}
				</div>
				<form
					onSubmit={addParty}
					aria-label={t('settings.players.addParty')}
					style={{
						display: 'grid',
						gap: T.space.two,
						paddingTop: T.space.three,
						borderTop: `1px solid ${T.bd}`,
					}}
				>
					<Field
						label={t('settings.players.addPartyLabel')}
						help={t('settings.players.addPartyHint')}
					>
						<Input
							value={partyDraft}
							maxLength={600}
							autoComplete="off"
							disabled={runtime.readOnly}
							onChange={(e: { target: { value: string } }) => setPartyDraft(e.target.value)}
						/>
					</Field>
					<div>
						<Button
							type="submit"
							size="sm"
							icon="add"
							disabled={addingParty || runtime.readOnly || !partyDraft.trim()}
						>
							{t('settings.players.addPartyAction')}
						</Button>
					</div>
				</form>
			</Panel>
			<InvitesPanel
				cloudReady={cloudReady}
				createOpen={inviteOpen}
				onCloseCreate={() => setInviteOpen(false)}
				campaign={campaignNameOf(runtime.state.commandCenter)}
				onNameCampaign={nameCampaign}
			/>
		</div>
	);
}
