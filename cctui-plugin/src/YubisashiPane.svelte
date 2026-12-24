<script lang="ts">
	import { Badge, Button, IconButton, Input, Select, Switch, Text, Toolbar } from '@dorsk/tsumikit';
	import type { PaneProps } from '../sdk/types.ts';
	import { canShareTab } from './capture.ts';
	import { messages as m } from './messages.ts';
	import { GRID_SIZES, YubiController } from './yubi.svelte.ts';

	let { session, composer, params, onclose }: PaneProps = $props();

	// svelte-ignore state_referenced_locally
	const ctl = new YubiController(session, composer);

	const statusText = $derived.by(() => {
		if (ctl.picking) return m.statusPicking;
		if (ctl.ruler) return m.statusRuler;
		switch (ctl.status) {
			case 'idle':
				return m.statusIdle;
			case 'loading':
				return m.statusLoading;
			case 'waiting':
				return m.statusWaiting;
			case 'connected':
				return ctl.sharing ? '' : m.statusConnected;
		}
	});
	let path = $derived(ctl.route);
	const options = $derived(
		ctl.previews.map((p) => ({ value: p.id, label: m.preview(p.port), hint: new URL(p.url).host }))
	);
	const gridOptions = GRID_SIZES.map((size) => ({ value: String(size), label: m.grid(size) }));

	let applied: string | null = null;
	$effect(() => {
		const wanted = params.url ?? '';
		if (wanted === applied) return;
		applied = wanted;
		void ctl.open(wanted);
	});
	$effect(() => () => ctl.destroy());

	function onKey(e: KeyboardEvent) {
		const key = e.key.toLowerCase();
		if (key !== 'c' && key !== 'r') return;
		if (e.altKey || e.ctrlKey || e.metaKey) return;
		const t = e.target as HTMLElement | null;
		if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
		e.preventDefault();
		if (key === 'c') ctl.togglePick();
		else ctl.toggleRuler();
	}

	async function openTab() {
		const tab = window.open('', '_blank');
		const url = await ctl.tabUrl();
		if (!tab) return;
		if (url) tab.location.href = url;
		else tab.close();
	}
</script>

<svelte:window onmessage={(e) => ctl.onMessage(e)} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="yubi" data-journey="yubisashi" aria-label={m.name} onkeydown={onKey}>
	<Toolbar density="compact" label={m.name}>
		<IconButton icon="x" box="sm" label={m.close} onclick={onclose} />
		{#if ctl.previews.length > 1}
			<Select
				size="sm"
				{options}
				value={ctl.selected?.id ?? ''}
				aria-label={m.previewLabel}
				onchange={(e) => ctl.select((e.currentTarget as HTMLSelectElement).value)}
				data-journey="preview"
			/>
		{/if}
		<Input
			size="sm"
			mono
			grow
			bind:value={path}
			placeholder={m.pathPlaceholder}
			aria-label={m.pathLabel}
			disabled={!ctl.selected}
			data-journey="path"
			onenter={(v) => ctl.navigate(v)}
		/>
		<div class="actions">
			<IconButton
				icon="retry"
				box="sm"
				label={m.reload}
				title={m.reload}
				disabled={!ctl.selected || ctl.refreshing}
				spin={ctl.refreshing}
				data-journey="reload"
				onclick={() => ctl.reload()}
			/>
			<IconButton
				icon="external"
				box="sm"
				label={m.openTab}
				title={m.openTab}
				disabled={!ctl.selected}
				onclick={openTab}
			/>
			<IconButton
				box="sm"
				variant={ctl.picking ? 'primary' : 'default'}
				pressed={ctl.picking}
				label={ctl.picking ? m.pickStop : m.pick}
				title={`${ctl.picking ? m.pickStop : m.pick} — ${m.pickKey}`}
				disabled={ctl.status !== 'connected'}
				data-journey="pick"
				onclick={() => ctl.togglePick()}
			>
				<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
			</IconButton>
			<IconButton
				box="sm"
				variant={ctl.ruler ? 'primary' : 'default'}
				pressed={ctl.ruler}
				label={ctl.ruler ? m.rulerStop : m.ruler}
				title={`${ctl.ruler ? m.rulerStop : m.ruler} — ${m.rulerKey}`}
				disabled={ctl.status !== 'connected'}
				data-journey="ruler"
				onclick={() => ctl.toggleRuler()}
			>
				<path
					d="M21.3 8.7 8.7 21.3a1 1 0 0 1-1.4 0l-4.6-4.6a1 1 0 0 1 0-1.4L15.3 2.7a1 1 0 0 1 1.4 0l4.6 4.6a1 1 0 0 1 0 1.4zM7.5 10.5l2 2M10.5 7.5l2 2M13.5 4.5l2 2M4.5 13.5l2 2"
				/>
			</IconButton>
			{#if canShareTab()}
				<IconButton
					box="sm"
					pressed={ctl.sharing}
					label={ctl.sharing ? m.shareStop : m.share}
					title={ctl.sharing ? m.shareStop : `${m.share} — ${m.shareHint}`}
					disabled={!ctl.sharing && (ctl.status !== 'connected' || !ctl.lookAllowed)}
					data-journey="share"
					onclick={() => ctl.toggleShare()}
				>
					<path
						d="M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3M8 21h8M12 17v4M17 8l5-5M17 3h5v5"
					/>
				</IconButton>
			{/if}
			{#if ctl.ruler}
				<Select
					size="sm"
					options={gridOptions}
					value={String(ctl.grid)}
					aria-label={m.gridLabel}
					data-journey="grid"
					onchange={(e) => ctl.setGrid(Number((e.currentTarget as HTMLSelectElement).value))}
				/>
			{/if}
		</div>
	</Toolbar>
	<div class="frame" bind:this={ctl.box}>
		{#if ctl.url}
			{#key ctl.epoch}
				<iframe
					bind:this={ctl.frame}
					src={ctl.url}
					title={m.frameTitle}
					sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
					onload={() => ctl.onFrameLoad()}
				></iframe>
			{/key}
		{/if}
	</div>
	{#if ctl.error}
		<div class="hint" role="alert">
			<Text size="sm" tone="danger">{ctl.error}</Text>
		</div>
	{/if}
	{#if ctl.lookNotice}
		<div class="notice" role="status" data-journey="look-notice">
			<Text size="sm" tone="accent">{ctl.lookNotice}</Text>
		</div>
	{/if}
	{#if ctl.hmr === 'lost'}
		<div class="notice hmr" role="alert" data-journey="hmr-lost">
			<Text size="sm" tone="danger">{m.hmrLost}</Text>
			<Button size="sm" data-journey="hmr-reload" onclick={() => ctl.reloadFrame()}>
				{m.hmrReload}
			</Button>
		</div>
	{/if}
	{#if ctl.activity.length}
		<ul class="activity" aria-label={m.activityLabel} data-journey="activity">
			{#each ctl.activity.slice(0, 5) as entry (entry.key)}
				<li>
					{#if entry.kind === 'showed'}
						<Button
							size="sm"
							variant="link"
							title={m.agentShowedAgain}
							data-journey="activity-show"
							onclick={() => ctl.focusShow(entry.id)}
						>
							{entry.text}
						</Button>
					{:else}
						<Text size="sm" tone="faint">{entry.text}</Text>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	<div class="status" data-journey="status" data-status={ctl.status}>
		{#if ctl.selected}
			{@const text = ctl.lookAllowed ? statusText : m.lookOff}
			{#if text}<Text size="sm" tone="faint">{text}</Text>{/if}
		{:else if ctl.disabled}
			<Text size="sm" tone="faint">{m.previewsDisabled}</Text>
		{:else if ctl.boot === 'pending'}
			<Text size="sm" tone="faint">{m.starting}</Text>
		{:else if ctl.boot === 'timeout'}
			<Text size="sm" tone="danger">{m.startTimeout}</Text>
			<Button size="sm" data-journey="retry-start" onclick={() => ctl.startServer()}>{m.retry}</Button>
		{:else}
			<Text size="sm" tone="faint">{m.empty}</Text>
		{/if}
		{#if ctl.sharing}
			<Badge tone="danger" size="sm" data-journey="sharing">{m.sharing}</Badge>
		{/if}
		{#if ctl.pins.length}
			<Badge tone="accent" size="sm">{m.pins(ctl.pins.length)}</Badge>
		{/if}
		{#if ctl.looks}
			<Badge tone="neutral" size="sm" data-journey="look-count">{m.looks(ctl.looks)}</Badge>
		{/if}
		<span class="consent">
			<Switch
				size="sm"
				label={m.lookAllow}
				labelVisible
				checked={ctl.lookAllowed}
				data-journey="look-allow"
				onclick={(e) => {
					e.preventDefault();
					ctl.setLookAllowed(!ctl.lookAllowed);
				}}
			/>
		</span>
	</div>
</section>

<style>
	.yubi {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-width: 0;
		background: var(--bg);
		border-right: 1px solid var(--border);
	}
	.actions {
		display: flex;
		align-items: center;
		gap: var(--sp-1);
		flex: none;
	}
	.status {
		display: flex;
		align-items: center;
		gap: var(--sp-2);
		padding: var(--sp-1) var(--sp-2);
		border-top: 1px solid var(--border);
		min-width: 0;
		flex-wrap: wrap;
	}
	.hint,
	.notice {
		padding: var(--sp-1) var(--sp-2);
		border-top: 1px solid var(--border);
	}
	.hmr {
		display: flex;
		align-items: center;
		gap: var(--sp-2);
		flex-wrap: wrap;
	}
	.activity {
		display: flex;
		flex-direction: column;
		gap: var(--sp-0-5);
		margin: 0;
		padding: var(--sp-1) var(--sp-2);
		list-style: none;
		border-top: 1px solid var(--border);
		min-width: 0;
	}
	.activity li {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.consent {
		margin-left: auto;
		flex: none;
	}
	.frame {
		flex: 1 1 auto;
		min-height: 0;
		background: var(--bg-elevated);
		/* Element capture needs a stacking context. */
		isolation: isolate;
	}
	iframe {
		display: block;
		width: 100%;
		height: 100%;
		border: 0;
	}
</style>
