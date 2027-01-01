interface Pictured { mainFileId: number | null; files: { id: number }[]; }

/** The product with the picture to show first in front, then oldest to newest. */
export function mainPhotoFirst<T extends Pictured | null>(product: T): T {
    product?.files.sort((a, b) => Number(b.id === product.mainFileId) - Number(a.id === product.mainFileId) || a.id - b.id);
    return product;
}
