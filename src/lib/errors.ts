/** Error de dominio con código estable y mensaje mostrable al usuario. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = "AppError";
  }
}
export const forbidden = () => new AppError("forbidden", "No tienes permiso para esta acción", 403);
export const notFound = (what = "Recurso") => new AppError("not_found", `${what} no encontrado`, 404);
