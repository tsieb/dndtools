import { describe, it, expect, vi } from 'vitest';
import { ddb, toItem, fromItem, guardedPut, postToConnection } from './aws.ts';

describe('DynamoDB marshalling (toItem / fromItem)', () => {
	it('marshals strings to {S} and numbers to {N} (stringified)', () => {
		expect(toItem({ connectionId: 'c-1', expiresAt: 1720000000 })).toEqual({
			connectionId: { S: 'c-1' },
			expiresAt: { N: '1720000000' },
		});
	});

	it('drops undefined attributes rather than writing NULL (DynamoDB rejects undefined)', () => {
		const item = toItem({ sessionId: 's-1', hostSessionId: undefined, name: 'Table' });
		expect(item).toEqual({ sessionId: { S: 's-1' }, name: { S: 'Table' } });
		expect('hostSessionId' in item).toBe(false);
	});

	it('unmarshals S and N attributes back to plain string values', () => {
		expect(fromItem({ connectionId: { S: 'c-1' }, expiresAt: { N: '1720000000' } })).toEqual({
			connectionId: 'c-1',
			expiresAt: '1720000000', // N comes back as a string — callers Number() where needed
		});
	});

	it('returns undefined for a missing item', () => {
		expect(fromItem(undefined)).toBeUndefined();
	});

	it('round-trips a flat record (numbers become strings on the way back)', () => {
		const original = { sourceKey: 'k', failedAt: '["2026-07-06T00:00:00Z"]', expiresAt: 42 };
		const back = fromItem(toItem(original));
		expect(back).toEqual({ sourceKey: 'k', failedAt: '["2026-07-06T00:00:00Z"]', expiresAt: '42' });
	});
});

describe('postToConnection', () => {
	it('sends JSON and returns true when the connection is live', async () => {
		const send = vi.fn().mockResolvedValue({});
		const client = { send } as never;

		const ok = await postToConnection(client, 'conn-1', { type: 'advertised', sessionId: 's-1' });

		expect(ok).toBe(true);
		expect(send).toHaveBeenCalledTimes(1);
		const cmd = send.mock.calls[0][0];
		// The command carries the target connection and a JSON-encoded body.
		expect(cmd.input.ConnectionId).toBe('conn-1');
		expect(JSON.parse(Buffer.from(cmd.input.Data).toString())).toEqual({
			type: 'advertised',
			sessionId: 's-1',
		});
	});

	it('returns false (swallows) when the peer connection is gone (410) so callers can prune it', async () => {
		const send = vi.fn().mockRejectedValue({ name: 'GoneException' });
		const client = { send } as never;

		await expect(postToConnection(client, 'stale', { type: 'ping' })).resolves.toBe(false);
	});

	it('rethrows non-Gone errors (a real failure must not look like a pruned connection)', async () => {
		const send = vi.fn().mockRejectedValue({ name: 'InternalServerError' });
		const client = { send } as never;

		await expect(postToConnection(client, 'conn', { type: 'ping' })).rejects.toMatchObject({
			name: 'InternalServerError',
		});
	});
});

describe('guardedPut (a Put that commits only while a row in another table still matches)', () => {
	const guard = {
		table: 'app',
		key: { pk: 'account#u', sk: 'entitlement' },
		condition: { expression: '#l = :l', names: { '#l': 'cloudLapsedAt' }, values: { ':l': 'T' } },
	};
	const condition = { expression: 'attribute_exists(#v)', names: { '#v': 'vaultId' } };
	const canceled = (...codes: string[]) =>
		Object.assign(new Error('canceled'), {
			name: 'TransactionCanceledException',
			CancellationReasons: codes.map((Code) => ({ Code })),
		});

	it('sends one transaction: the ConditionCheck on the guard row, then the conditional Put', async () => {
		const send = vi.spyOn(ddb, 'send').mockResolvedValueOnce({} as never);
		await expect(guardedPut('ops', { vaultId: 'v', sk: 's' }, condition, guard)).resolves.toBe(
			true,
		);
		const input = (
			send.mock.calls[0]![0] as unknown as {
				input: {
					TransactItems: Array<Record<string, { TableName: string; ConditionExpression: string }>>;
				};
			}
		).input;
		expect(input.TransactItems.map((item) => Object.keys(item)[0])).toEqual([
			'ConditionCheck',
			'Put',
		]);
		expect(input.TransactItems[0]!.ConditionCheck).toMatchObject({
			TableName: 'app',
			ConditionExpression: '#l = :l',
		});
		expect(input.TransactItems[1]!.Put).toMatchObject({ TableName: 'ops' });
		send.mockRestore();
	});

	it('returns false when either condition fails, and retries a transaction conflict', async () => {
		const send = vi
			.spyOn(ddb, 'send')
			.mockRejectedValueOnce(canceled('ConditionalCheckFailed', 'None'))
			.mockRejectedValueOnce(canceled('None', 'TransactionConflict'))
			.mockResolvedValueOnce({} as never);
		await expect(guardedPut('ops', { vaultId: 'v', sk: 's' }, condition, guard)).resolves.toBe(
			false,
		);
		await expect(guardedPut('ops', { vaultId: 'v', sk: 's' }, condition, guard)).resolves.toBe(
			true,
		);
		send.mockRestore();
	});

	it('rethrows service faults instead of reporting a failed condition', async () => {
		const send = vi
			.spyOn(ddb, 'send')
			.mockRejectedValueOnce(canceled('ThrottlingError', 'None'))
			.mockRejectedValueOnce(Object.assign(new Error('boom'), { name: 'InternalServerError' }));
		await expect(guardedPut('ops', { vaultId: 'v', sk: 's' }, condition, guard)).rejects.toThrow();
		await expect(guardedPut('ops', { vaultId: 'v', sk: 's' }, condition, guard)).rejects.toThrow(
			'boom',
		);
		send.mockRestore();
	});
});
