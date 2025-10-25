import { publicProcedure, router } from '../trpc';
import { db } from '../../db/db_index';
import { specializationsTable } from '../../db/schema';

export const specializationRouter = router({
  getSpecializations: publicProcedure.query(async () => {
    const specializations = await db.query.specializationsTable.findMany();
    return specializations;
  }),
});
