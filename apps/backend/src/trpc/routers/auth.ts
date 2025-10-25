import { z } from 'zod';
import { publicProcedure, protectedProcedure, router } from '../trpc';
import { db } from '../../db/db_index';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  usersTable,
  userRolesTable,
  roleInfoTable,
  mobileNumbersTable,
  notifCredsTable,
  userInfoTable,
} from '../../db/schema';
import { eq, inArray } from 'drizzle-orm';
import { ApiError } from '../../lib/api-error';

async function savePushToken(userId: number, pushToken: string) {
  if (!pushToken) return;

  const existing = await db.query.notifCredsTable.findFirst({
    where: eq(notifCredsTable.userId, userId),
  });
  if (existing) {
    await db
      .update(notifCredsTable)
      .set({ pushToken, addedOn: new Date() })
      .where(eq(notifCredsTable.userId, userId));
  } else {
    await db.insert(notifCredsTable).values({ userId, pushToken });
  }
}

export const authRouter = router({
  login: publicProcedure
    .input(
      z.object({
        login: z.string(),
        password: z.string(),
        useUsername: z.boolean().optional().default(false),
        expoPushToken: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { login, password, useUsername, expoPushToken } = input;

      if (!login || !password) {
        throw new ApiError('Missing credentials', 400);
      }

      let user;
      let mobileRecord;
      if (useUsername) {
        user = await db.query.usersTable.findFirst({
          where: eq(usersTable.username, login),
          with: {
            userInfo: true,
            mobileNumber: true,
          },
        });
      } else {
        mobileRecord = await db.query.mobileNumbersTable.findFirst({
          where: eq(mobileNumbersTable.mobile, login),
        });
        user = await db.query.usersTable.findFirst({
          where: eq(mobileNumbersTable.mobile, login),
          with: {
            userInfo: true,
            mobileNumber: true,
          },
        });
      }

      if (!user || !user.userInfo) {
        throw new ApiError(
          useUsername ? 'Invalid username or password' : 'Invalid mobile number or password',
          401
        );
      }

      if (user.userInfo.isSuspended) {
        throw new ApiError('Account has been suspended', 403);
      }

      let passwordToCompare = mobileRecord?.password;
      if (useUsername) {
        passwordToCompare = user.userInfo.password;
      }

      const isPasswordValid = await bcrypt.compare(password, passwordToCompare || '');
      if (!isPasswordValid) {
        throw new ApiError('Invalid credentials', 401);
      }

      const userRolesData = await db
        .select({ roleId: userRolesTable.roleId })
        .from(userRolesTable)
        .where(eq(userRolesTable.userId, user.id));

      const roleIds = userRolesData.map((ur) => ur.roleId);

      let roleNames: string[] = [];
      if (roleIds.length > 0) {
        const roles = await db
          .select({ name: roleInfoTable.name })
          .from(roleInfoTable)
          .where(roleIds.length > 1 ? inArray(roleInfoTable.id, roleIds) : eq(roleInfoTable.id, roleIds[0]));

        roleNames = roles.map((r) => r.name);
      }

      const tokenPayload = {
        userId: user.id,
        email: user.email,
        mobile: mobileRecord?.mobile,
        roles: roleNames,
        tokenVersion: user.userInfo.activeTokenVersion,
      };

      const token = jwt.sign(tokenPayload, process.env.JWT_SECRET || 'your-secret-key', {
        expiresIn: '30d',
      });

      await savePushToken(user.id, expoPushToken || '');

      return {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          mobile: mobileRecord?.mobile,
          roles: roleNames,
        },
        token,
        message: 'Login successful',
      };
    }),

  logout: protectedProcedure.mutation(async ({ ctx }) => {
    // For logout, client-side token removal is sufficient
    // Optionally, invalidate token version or add to blacklist
    return { message: 'Logged out successfully' };
  }),

  signup: publicProcedure
    .input(
      z.object({
        name: z.string(),
        email: z.string().email(),
        mobile: z.string(),
        address: z.string(),
        password: z.string(),
        username: z.string().optional(),
        role: z.string().optional(),
        profilePic: z.string().optional(), // base64 or file data
      })
    )
    .mutation(async ({ input }) => {
      const { name, email, mobile, address, password, username, role, profilePic } = input;

      // Validate required fields
      if (!name || !email || !mobile || !password) {
        throw new ApiError('Missing required fields', 400);
      }

      // Check if user with the same mobile already exists
      const existingUser = await db
        .select()
        .from(usersTable)
        .leftJoin(
          mobileNumbersTable,
          eq(mobileNumbersTable.id, usersTable.mobileId)
        )
        .where(eq(mobileNumbersTable.mobile, mobile));

      if (existingUser.length > 0) {
        throw new ApiError('User with this mobile number already exists', 409);
      }

      // Hash the password
      const saltRounds = 10;
      const hashedPassword = await bcrypt.hash(password, saltRounds);

      let profilePicUrl = null;
      if (profilePic) {
        // Handle profile pic upload to S3
        // This would need to be implemented similar to the controller
        // For now, we'll skip this part
      }

      // Start a transaction
      return await db.transaction(async (tx) => {
        // Create mobile record
        const mobileRecord = await tx
          .insert(mobileNumbersTable)
          .values({ mobile })
          .returning();

        // Create user
        const [newUser] = await tx
          .insert(usersTable)
          .values({
            name,
            email,
            mobileId: mobileRecord[0].id,
            address,
            username: username || null,
            joinDate: new Date().toISOString(),
            profilePicUrl,
          })
          .returning();

        if (!newUser) {
          throw new ApiError('Failed to create user', 500);
        }

        // Create user info with password
        await tx.insert(userInfoTable).values({
          userId: newUser.id,
          password: hashedPassword,
          isSuspended: false,
          activeTokenVersion: 1,
        });

        // Assign role - default to 'patient' if not provided
        const roleToAssign = role || 'patient';
        const roleInfo = await tx.query.roleInfoTable.findFirst({
          where: eq(roleInfoTable.name, roleToAssign),
        });

        if (roleInfo) {
          await tx.insert(userRolesTable).values({
            userId: newUser.id,
            roleId: roleInfo.id,
            addDate: new Date().toISOString(),
          });
        }

        return {
          user: {
            id: newUser.id,
            name: newUser.name,
            email: newUser.email,
            mobile: mobileRecord[0].mobile,
            profilePicUrl: newUser.profilePicUrl,
          },
          message: 'User created successfully',
        };
      });
    }),
});