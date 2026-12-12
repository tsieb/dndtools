import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	CHARACTER_ENTITY_TYPE,
	WIDGET_TEXT_MESSAGE_PREFIX,
	dispatchCommand,
	findWidgetDefinition,
	type CoreCommand,
	type CoreStateSlice,
} from '@dndtools/core';
import {
	DM_ACTOR,
	OBSERVER_ACTOR,
	PLAYER_ACTOR,
	buildInitialState,
	makeEnvironment,
} from '@dndtools/core/testing';
import { campaignPartyAvatars } from './templates/Hub';
import { englishTranslate, resolveHomeSource } from './homeSources';

// RC-UX-6.2 — the hero reads one campaign name, and a party named in Settings › Players shows as
// avatars before anyone has a character.

function accept(state: CoreStateSlice, command: CoreCommand): CoreStateSlice {
	const result = dispatchCommand(state, makeEnvironment(), command);
	if (result.status !== 'accepted') throw new Error(result.rejection.message);
	return result.nextState;
}

function resume(state: CoreStateSlice) {
	return resolveHomeSource(state, DM_ACTOR, 'resume', englishTranslate).rows;
}

describe('campaign hero identity and party', () => {
	it('heads the hero with the placeholder until the campaign is named, then with its name', () => {
		const start = buildInitialState(DM_ACTOR);
		expect(resume(start)[0]?.primary).toBe('Your campaign');
		const named = accept(start, {
			type: 'campaign.set-identity',
			actorId: DM_ACTOR.id,
			payload: { name: 'Lantern Coast' },
		});
		expect(resume(named)[0]?.primary).toBe('Lantern Coast');
	});

	it('lists the seated players with no character as avatars, with their initials', () => {
		const state = accept(buildInitialState(DM_ACTOR, OBSERVER_ACTOR), {
			type: 'permission.add-players',
			actorId: DM_ACTOR.id,
			payload: { displayNames: ['Ada Quill', 'Brannoc'] },
		});
		// Player seats are a hero concern; the resume query remains a single target row.
		expect(resume(state)).toHaveLength(1);
		const rows = campaignPartyAvatars(state);
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => [row.primary, row.avatar])).toEqual([
			['Ada Quill', 'AQ'],
			['Brannoc', 'B'],
		]);
		// The observer is not in the party; nor is the DM.
		expect(rows.map((row) => row.primary)).not.toContain(OBSERVER_ACTOR.displayName);
		expect(rows.map((row) => row.primary)).not.toContain(DM_ACTOR.displayName);
	});

	it('drops a player once they own a PC, which the party source draws instead', () => {
		const state = accept(buildInitialState(DM_ACTOR, PLAYER_ACTOR), {
			type: 'character.quick-create',
			actorId: DM_ACTOR.id,
			payload: { kind: 'npc', name: 'Sera', visibility: 'shared' },
		});
		expect(campaignPartyAvatars(state).map((row) => row.id)).toEqual([PLAYER_ACTOR.id]);
		const character = Object.values(state.characters.characters)[0]!;
		// Quick-create does not create PCs; the guided draft flow does, with an owner grant.
		character.kind = 'pc';
		state.permissions.grants = [
			...state.permissions.grants,
			{
				id: 'grant-owner',
				entityType: CHARACTER_ENTITY_TYPE,
				entityId: character.id,
				playerActorId: PLAYER_ACTOR.id,
				capabilitySet: 'owner',
				createdBy: DM_ACTOR.id,
				createdAt: '2026-10-08T00:00:00.000Z',
			},
		];
		expect(campaignPartyAvatars(state)).toHaveLength(0);
	});
});

describe('the library card in a release build', () => {
	afterEach(() => vi.unstubAllEnvs());
	const maps = () =>
		resolveHomeSource(
			buildInitialState(DM_ACTOR),
			DM_ACTOR,
			'library-sections',
			englishTranslate,
		).rows.find((row) => row.id === 'atlas');

	it('counts maps on the dev server', () => {
		expect(maps()?.secondary).toBe('0 maps');
	});

	it('names Maps as coming soon while the map builder is gated', () => {
		vi.stubEnv('VITE_COMING_SOON', '1');
		expect(maps()?.secondary).toBe('Coming soon');
	});
});

describe('the hub calls them screens, as the rest of the app does', () => {
	/** What a hub template shows for an intent or field stored as an `i18n:` reference. */
	const shown = (value: string) =>
		value.startsWith(WIDGET_TEXT_MESSAGE_PREFIX)
			? englishTranslate(value.slice(WIDGET_TEXT_MESSAGE_PREFIX.length) as never)
			: value;

	it('words the hero and the screen tiles with "screen"', () => {
		const state = accept(buildInitialState(DM_ACTOR), {
			type: 'scene.create',
			actorId: DM_ACTOR.id,
			payload: { name: 'Harbor', description: '', visibility: 'shared', tags: [] },
		});
		expect(resume(state)[0]?.secondary).toBe('Resume or open a screen to run live play');
		const tiles = resolveHomeSource(state, DM_ACTOR, 'table-scenes', englishTranslate).rows;
		expect(tiles.find((tile) => tile.primary === 'Harbor')?.secondary).toBe('Screen · 0 widgets');
	});

	it('labels the hub parts’ actions and heading with "screen"', () => {
		const state = buildInitialState(DM_ACTOR);
		const labels = (type: string) =>
			(findWidgetDefinition(state.widgets, type)?.intents ?? []).map((intent) =>
				shown(intent.displayName),
			);
		expect(labels('home-hero')).toEqual(expect.arrayContaining(['Enter screen', 'Open screen']));
		expect(labels('home-scenes')).toEqual(expect.arrayContaining(['Open screen', 'New screen']));
		expect(labels('home-create')).toContain('New screen');
		const heading = findWidgetDefinition(state.widgets, 'home-scenes')?.configFields?.find(
			(field) => field.key === 'heading',
		);
		expect(shown(String(heading?.default ?? ''))).toBe('Screens');
		for (const type of ['home-hero', 'home-scenes', 'home-create'])
			for (const label of labels(type)) expect(label).not.toMatch(/\bscenes?\b/i);
	});
});
