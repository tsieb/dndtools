import { useNavigate } from 'react-router-dom';
import { Badge, Button, EmptyState } from '../ds';
import { useI18n, type MessageKey } from '../i18n';
import { Page } from './screen-kit';
import type { ComingSoonArea } from './releaseScope';

const COPY: Record<ComingSoonArea, { title: MessageKey; body: MessageKey; illustration: string }> =
	{
		atlas: {
			title: 'comingSoon.atlas.title',
			body: 'comingSoon.atlas.body',
			illustration: 'map-library',
		},
		community: {
			title: 'comingSoon.community.title',
			body: 'comingSoon.community.body',
			illustration: 'community-empty',
		},
		publicWiki: {
			title: 'comingSoon.publicWiki.title',
			body: 'comingSoon.publicWiki.body',
			illustration: 'publish-empty',
		},
	};

/**
 * What a release build renders in place of an unfinished area (see `releaseScope.ts`). Inside the
 * shell it sits on an ordinary page; `standalone` is for chrome-less routes such as `/wiki`, where
 * it also offers the way back to the app.
 */
export function ComingSoon({
	area,
	standalone = false,
}: {
	area: ComingSoonArea;
	standalone?: boolean;
}) {
	const { t } = useI18n();
	const navigate = useNavigate();
	const copy = COPY[area];
	const body = (
		<EmptyState
			illustration={copy.illustration}
			// Chrome-less routes have no shell heading, so the page title is its own <h1> above.
			title={standalone ? undefined : t(copy.title)}
			description={
				<>
					<Badge status="accent">{t('comingSoon.badge')}</Badge>
					<span style={{ display: 'block', marginTop: 'var(--space-2)' }}>{t(copy.body)}</span>
				</>
			}
			action={
				standalone ? (
					<Button variant="secondary" onClick={() => navigate('/')}>
						{t('comingSoon.home')}
					</Button>
				) : undefined
			}
			data-coming-soon={area}
		/>
	);
	if (standalone)
		return (
			<main
				style={{
					minHeight: '100%',
					display: 'flex',
					flexDirection: 'column',
					alignItems: 'center',
					justifyContent: 'center',
					padding: 'var(--space-6)',
				}}
			>
				<h1
					style={{
						margin: 'var(--space-0)',
						fontFamily: 'var(--font-sans)',
						fontSize: 'var(--text-lg)',
						fontWeight: 'var(--font-weight-semibold)',
						color: 'var(--color-text-primary)',
						textAlign: 'center',
					}}
				>
					{t(copy.title)}
				</h1>
				{body}
			</main>
		);
	return <Page max={720}>{body}</Page>;
}
