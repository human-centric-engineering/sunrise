/**
 * /admin/orchestration/evaluations/datasets
 *
 * Server-rendered list of the caller's evaluation datasets. Renders the
 * Evaluation 101 card alongside the table when the list is empty, so a
 * first-time user lands on guidance + a single concrete next action
 * ("Upload a dataset") rather than a blank screen.
 */

import type { Metadata } from 'next';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Evaluation101Card } from '@/components/admin/orchestration/evaluations-foundations/evaluation-101-card';
import {
  DatasetsTable,
  type DatasetListItem,
} from '@/components/admin/orchestration/evaluations-foundations/datasets-table';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Datasets · AI Orchestration',
  description: 'Test case collections used to run batch evaluations.',
};

export default async function DatasetsListPage(): Promise<React.ReactElement> {
  // A failed load reaches the error boundary rather than reading as "No datasets yet".
  const { data: datasets } = await requireServerData<DatasetListItem[]>(
    `${API.ADMIN.ORCHESTRATION.EVAL_DATASETS}?limit=50`
  );

  return (
    <div className="space-y-6">
      <PageHeader description={<>Collections of test cases for batch evaluation runs.</>} />

      {datasets.length === 0 ? (
        <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
          <Card>
            <CardContent className="text-muted-foreground py-12 text-center text-sm">
              <p>No datasets yet.</p>
              <Button asChild className="mt-4">
                <Link href="/admin/orchestration/evaluations/datasets/new">
                  Upload or generate your first dataset
                </Link>
              </Button>
            </CardContent>
          </Card>
          <Evaluation101Card hideSection="datasets" />
        </div>
      ) : (
        <DatasetsTable datasets={datasets} />
      )}
    </div>
  );
}
