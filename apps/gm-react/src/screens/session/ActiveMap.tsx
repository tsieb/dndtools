import { useMemo } from 'react';
import {
	deliveredMapIdsForActor,
	getMapViewForActor,
	listMapsForActor,
	queryMapLayers,
} from '@dndtools/core';
import { Button, Select } from '../../ds';
import { useI18n } from '../../i18n';
import { Panel, SetRow, T } from '../../app/screen-kit';
import { PlayerViewAssignments, TableViewRow } from '../../app/ProjectionControl';
import { MapCanvas } from '../../app/map/canvas/MapCanvas';
import { pickRasterAssetId } from '../../app/mapGeometry';
import { useRuntime } from '../../runtime/RuntimeContext';
import { isRouteComingSoon } from '../../app/releaseScope';

type MapEntry = ReturnType<typeof listMapsForActor>[number];

export function StagePanel({
	maps,
	activeMapId,
	isDm,
	isLive,
	previewing,
	onSelect,
	onProject,
}: {
	maps: MapEntry[];
	activeMapId: string | null;
	isDm: boolean;
	isLive: boolean;
	previewing: boolean;
	onSelect: (mapId: string) => void;
	onProject: () => void;
}) {
	const { t } = useI18n();
	if (!isDm) return null;
	return (
		<Panel title={t('session.stage.title')}>
			{/* RC-SES-7.2 — what every player sees comes first: one scene for the whole table (and
			    anyone who joins later), before the map and the per-player exceptions below. */}
			<TableViewRow isLive={isLive} previewing={previewing} />
			{maps.length === 0 ? (
				<div style={{ font: `var(--text-sm) ${T.sans}`, color: T.sub }}>
					{/* A release build has no map builder to send the GM to (releaseScope.ts). */}
					{t(isRouteComingSoon('/atlas') ? 'session.stage.noMapsSoon' : 'session.stage.noMaps')}
				</div>
			) : (
				<>
					<SetRow
						label={t('session.stage.activeMap')}
						help={t('session.stage.activeMapHelp')}
						control={
							<Select
								aria-label={t('session.stage.activeMap')}
								value={activeMapId ?? ''}
								disabled={previewing}
								options={[
									// Only offered while nothing IS staged, i.e. as an honest description of the
									// current value. Clearing the active map is not expressible as a command
									// (`session.set-active-map` requires a real id), so leaving "— none —"
									// selectable meant the DM picked it, the dropdown snapped back, and nothing
									// explained why.
									...(activeMapId ? [] : [{ value: '', label: t('session.stage.noneOption') }]),
									...maps.map((m) => ({ value: m.id, label: m.name })),
								]}
								onChange={(e: { target: { value: string } }) => {
									if (e.target.value) onSelect(e.target.value);
								}}
							/>
						}
					/>
					<Button
						variant="secondary"
						size="sm"
						icon="visibility-players"
						disabled={!isLive || previewing || !activeMapId}
						title={
							previewing
								? t('player.blockedPreview')
								: !isLive
									? t('widgetBody.sessionOnly')
									: !activeMapId
										? `${t('session.stage.activeMap')} · ${t('extensions.customTypes.required')}`
										: undefined
						}
						onClick={onProject}
					>
						{t('session.stage.project')}
					</Button>
				</>
			)}
			{/* RC-MAP-2.3 — the staged map itself, not just its name. The DM picking what the table looks
			    at could not see it from here, so "is the fight on the right board" meant leaving the
			    session screen. Read-only: the same shared renderer the Atlas and the editor use, with the
			    running combat's tokens drawn over it. */}
			<StagePreview mapId={activeMapId} />
			{/* RC-CAN-6.2: the Everyone row at the top shows one scene to the whole table; these rows
			    send a DIFFERENT scene to one player as an exception, which holds until the table is
			    shown a scene again. */}
			<PlayerViewAssignments isLive={isLive} previewing={previewing} />
		</Panel>
	);
}

/**
 * RC-MAP-2.3 — the read-only preview of the staged map. Every read is actor-scoped
 * (`getMapViewForActor` with the running combat), so the preview shows exactly what this actor may
 * see and the overlay carries no visibility decision of its own. No gesture is offered: authoring
 * lives in the map editor, and a control here that could not dispatch would be a dead control.
 */
function StagePreview({ mapId }: { mapId: string | null }) {
	const runtime = useRuntime();
	const { t } = useI18n();
	const actorId = runtime.defaultActorId;
	const { maps, permissions, session } = runtime.state;
	const view = useMemo(() => {
		if (!mapId) return null;
		const result = getMapViewForActor(maps, permissions, actorId, mapId, {
			deliveredMapIds: deliveredMapIdsForActor(session, actorId),
			combat: session.combat,
		});
		return result.kind === 'available' ? result : null;
	}, [maps, permissions, actorId, mapId, session]);
	const layers = useMemo(
		() => (mapId ? queryMapLayers(maps, permissions, actorId, { mapId }).layers : []),
		[maps, permissions, actorId, mapId],
	);
	const rasterAssetId = useMemo(
		() => (view ? pickRasterAssetId(maps.maps[view.mapId]?.assetIds ?? [], maps.assets) : null),
		[view, maps],
	);
	if (!mapId) return null;
	if (!view) {
		return (
			<div style={{ font: `var(--text-sm) ${T.sans}`, color: T.sub }}>
				{t('session.stage.previewGone')}
			</div>
		);
	}
	return (
		<div
			style={{ borderRadius: 'var(--radius-sm)', overflow: 'hidden', border: `1px solid ${T.bd}` }}
		>
			<MapCanvas
				view={view}
				layers={layers}
				isDm
				height={200}
				rasterAssetId={rasterAssetId}
				compactCombat
				style={{ borderRadius: T.radius.none, border: 'none' }}
			/>
		</div>
	);
}
