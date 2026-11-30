export type AccessType = 'PUT_ONLY' | 'PICK_ONLY' | 'BOTH' | 'VIEW_ONLY';

export interface User {
  id: number;
  first_name: string;
  last_name: string;
  role: 'ADMIN' | 'USER';
  access_type?: AccessType;
  user_id: string;
  email: string | null;
  is_active?: boolean;
  created_by: string;
  updated_by: string;
  created_at: string;
  created_user_first_name?: string;
  created_user_last_name?: string;
  created_user_id?: string;
}

export interface LoginPayload {
  user_id: string;
  password: string;
}

export interface LoginResponse {
  success: boolean;
  data: User & { id_token: string };
}

export interface CreateUserPayload {
  first_name: string;
  last_name: string;
  role: 'ADMIN' | 'USER';
  access_type?: AccessType;
  user_id: string;
  email?: string;
  password: string;
  is_active?: boolean;
}

export interface UpdateUserPayload {
  first_name?: string;
  last_name?: string;
  role?: 'ADMIN' | 'USER';
  access_type?: AccessType;
  user_id?: string;
  email?: string;
  is_active?: boolean;
}

export interface ChangePasswordPayload {
  id: number;
  password: string;
}
