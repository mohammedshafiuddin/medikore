import { router } from '../trpc';
import { authRouter } from './auth';
import { userRouter } from './user';
import { hospitalRouter } from './hospital';
import { doctorRouter } from './doctor';
import { tokenRouter } from './token';
import { specializationRouter } from './specialization';
import { myDoctorsRouter } from './my-doctors';
import { paymentsRouter } from './payments';

export const appRouter = router({
  auth: authRouter,
  user: userRouter,
  hospital: hospitalRouter,
  doctor: doctorRouter,
  token: tokenRouter,
  specialization: specializationRouter,
  myDoctors: myDoctorsRouter,
  payments: paymentsRouter,
});

export type AppRouter = typeof appRouter;