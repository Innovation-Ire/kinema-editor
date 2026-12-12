import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import { type ListResponse, QUERY_KEYS, type Role, type Team, type User } from "#shared/contract.ts";

/* The team (implicit) and its members. Members are one page of up to 200,
   ordered by name: a team this app serves is far smaller than that. */

export function teamQueryOptions() {
	return queryOptions({
		queryKey: QUERY_KEYS.team(),
		queryFn: ({ signal }) => api<{ team: Team }>("/api/team", { signal }),
	});
}

export function useTeam() {
	return useQuery(teamQueryOptions());
}

export function membersQueryOptions() {
	return queryOptions({
		queryKey: QUERY_KEYS.members(),
		queryFn: ({ signal }) => api<ListResponse<User>>("/api/team/members?limit=200", { signal }),
	});
}

export function useMembers(options?: { enabled?: boolean }) {
	return useQuery({ ...membersQueryOptions(), enabled: options?.enabled ?? true });
}

/* Admin only (the Worker enforces it). The member's role flips in the
   cached member list at once and rolls back if the request fails. */
export function useUpdateMemberRole() {
	const queryClient = useQueryClient();
	const key = QUERY_KEYS.members();
	return useMutation({
		mutationFn: ({ userId, role }: { userId: string; role: Role }) =>
			api<{ member: User }>(`/api/team/members/${encodeURIComponent(userId)}`, {
				method: "PATCH",
				body: { role },
			}),
		onMutate: async ({ userId, role }) => {
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<ListResponse<User>>(key);
			if (previous) {
				queryClient.setQueryData<ListResponse<User>>(key, {
					...previous,
					data: previous.data.map((member) => (member.id === userId ? { ...member, role } : member)),
				});
			}
			return { previous };
		},
		onError: (_error, _variables, context) => {
			if (context?.previous) queryClient.setQueryData(key, context.previous);
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: key });
			void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.whoami() });
		},
	});
}
