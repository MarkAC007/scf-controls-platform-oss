// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchAssurancePolicy, updateAssurancePolicy, type AssurancePolicy } from '../data/apiClient'

const assurancePolicyKey = (orgId: string) => ['assurance-policy', orgId] as const

/** What the organisation requires before it trusts a review of evidence. */
export function useAssurancePolicy(orgId: string) {
  return useQuery<AssurancePolicy>({
    queryKey: assurancePolicyKey(orgId),
    queryFn: () => fetchAssurancePolicy(orgId),
    staleTime: 5 * 60 * 1000, // 5 minutes
  })
}

export function useUpdateAssurancePolicy(orgId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (changes: Partial<AssurancePolicy>) => updateAssurancePolicy(orgId, changes),
    onSuccess: saved => {
      client.setQueryData(assurancePolicyKey(orgId), saved)
      // The approval rule decides which AI assessments these scores count.
      void client.invalidateQueries({ queryKey: ['capability-themes'] })
      void client.invalidateQueries({ queryKey: ['capability-themes-evidence-posture'] })
    },
  })
}
