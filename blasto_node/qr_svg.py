"""Byte-mode QR codes as SVG. Versions 1 to 15, error correction M."""

# Error correction M: (ec codewords per block, group1 blocks, group1 data, group2 blocks, group2 data)
_ECC_M = (
    None,
    (10, 1, 16, 0, 0),
    (16, 1, 28, 0, 0),
    (26, 1, 44, 0, 0),
    (18, 2, 32, 0, 0),
    (24, 2, 43, 0, 0),
    (16, 4, 27, 0, 0),
    (18, 4, 31, 0, 0),
    (22, 2, 38, 2, 39),
    (22, 3, 36, 2, 37),
    (26, 4, 43, 1, 44),
    (30, 1, 50, 4, 51),
    (22, 6, 36, 2, 37),
    (22, 8, 37, 1, 38),
    (24, 4, 40, 5, 41),
    (24, 5, 41, 5, 42),
)
_ALIGN = (
    None, (), (6, 18), (6, 22), (6, 26), (6, 30), (6, 34),
    (6, 22, 38), (6, 24, 42), (6, 26, 46), (6, 28, 50),
    (6, 30, 54), (6, 32, 58), (6, 34, 62), (6, 26, 46, 66), (6, 26, 48, 70),
)
_EXP = [0] * 512
_LOG = [0] * 256
_x = 1
for _i in range(255):
    _EXP[_i] = _x
    _LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _EXP[_i] = _EXP[_i - 255]


def _mul(a, b):
    return 0 if a == 0 or b == 0 else _EXP[_LOG[a] + _LOG[b]]


def _rs_generator(degree):
    poly = [1]
    for i in range(degree):
        nxt = [0] * (len(poly) + 1)
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _mul(coef, _EXP[i])
        poly = nxt
    return poly


def _rs_encode(data, degree):
    gen = _rs_generator(degree)
    ecc = [0] * degree
    for byte in data:
        factor = byte ^ ecc[0]
        ecc = ecc[1:] + [0]
        if factor:
            for i in range(degree):
                ecc[i] ^= _mul(gen[i + 1], factor)
    return ecc


def _capacity(version):
    _ec, g1, d1, g2, d2 = _ECC_M[version]
    return g1 * d1 + g2 * d2


def _version_for(nbytes):
    for version in range(1, 16):
        count_bits = 8 if version < 10 else 16
        needed = 4 + count_bits + 8 * nbytes
        if needed <= _capacity(version) * 8:
            return version
    raise ValueError("QR payload is too long")


def _bits_to_bytes(bits, size):
    bits = bits + "0" * ((8 - len(bits) % 8) % 8)
    data = [int(bits[i:i + 8], 2) for i in range(0, len(bits), 8)]
    pad = (0xEC, 0x11)
    i = 0
    while len(data) < size:
        data.append(pad[i % 2])
        i += 1
    return data[:size]


def _codewords(payload, version):
    data = payload.encode("utf-8")
    count_bits = 8 if version < 10 else 16
    bits = "0100" + format(len(data), f"0{count_bits}b") + "".join(format(b, "08b") for b in data)
    capacity = _capacity(version) * 8
    bits += "0" * min(4, capacity - len(bits))
    raw = _bits_to_bytes(bits, _capacity(version))
    ec, g1, d1, g2, d2 = _ECC_M[version]
    blocks, eccs, offset = [], [], 0
    for count, size in ((g1, d1), (g2, d2)):
        for _ in range(count):
            block = raw[offset:offset + size]
            offset += size
            blocks.append(block)
            eccs.append(_rs_encode(block, ec))
    out = []
    for i in range(max(len(b) for b in blocks)):
        for block in blocks:
            if i < len(block):
                out.append(block[i])
    for i in range(ec):
        for block in eccs:
            out.append(block[i])
    return out


def _size(version):
    return 21 + 4 * (version - 1)


def _finder(grid, reserved, row, col):
    for r in range(-1, 8):
        for c in range(-1, 8):
            rr, cc = row + r, col + c
            if 0 <= rr < len(grid) and 0 <= cc < len(grid):
                dark = 0 <= r <= 6 and 0 <= c <= 6 and (r in (0, 6) or c in (0, 6) or (2 <= r <= 4 and 2 <= c <= 4))
                grid[rr][cc] = dark
                reserved[rr][cc] = True


def _align(grid, reserved, version):
    centers = _ALIGN[version]
    last = _size(version) - 7
    for r in centers:
        for c in centers:
            if (r, c) in ((6, 6), (6, last), (last, 6)):
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    grid[r + dr][c + dc] = max(abs(dr), abs(dc)) != 1
                    reserved[r + dr][c + dc] = True


def _format_bits(mask):
    data = (0b00 << 3) | mask  # ECC M is 00
    bits = data << 10
    poly = 0b10100110111
    for i in range(14, 9, -1):
        if bits & (1 << i):
            bits ^= poly << (i - 10)
    return ((data << 10) | bits) ^ 0b101010000010010


def _version_bits(version):
    bits = version << 12
    poly = 0b1111100100101
    for i in range(17, 11, -1):
        if bits & (1 << i):
            bits ^= poly << (i - 12)
    return (version << 12) | bits


def _place_format(grid, reserved, mask):
    bits = _format_bits(mask)
    n = len(grid)
    positions = (
        [(8, i) for i in range(6)] + [(8, 7), (8, 8), (7, 8)] + [(i, 8) for i in range(5, -1, -1)]
    )
    other = (
        [(n - 1 - i, 8) for i in range(7)] + [(8, n - 8 + i) for i in range(8)]
    )
    for i in range(15):
        dark = bool(bits & (1 << (14 - i)))
        r, c = positions[i]
        grid[r][c] = dark
        reserved[r][c] = True
        r, c = other[i]
        grid[r][c] = dark
        reserved[r][c] = True
    grid[n - 8][8] = True
    reserved[n - 8][8] = True


def _place_version(grid, reserved, version):
    if version < 7:
        return
    bits = _version_bits(version)
    n = len(grid)
    for i in range(18):
        dark = bool(bits & (1 << i))
        r, c = divmod(i, 3)
        grid[r][n - 11 + c] = dark
        reserved[r][n - 11 + c] = True
        grid[n - 11 + c][r] = dark
        reserved[n - 11 + c][r] = True


def _mask_fn(mask, r, c):
    return (
        (r + c) % 2 == 0,
        r % 2 == 0,
        c % 3 == 0,
        (r + c) % 3 == 0,
        (r // 2 + c // 3) % 2 == 0,
        (r * c) % 2 + (r * c) % 3 == 0,
        ((r * c) % 2 + (r * c) % 3) % 2 == 0,
        ((r + c) % 2 + (r * c) % 3) % 2 == 0,
    )[mask]


def _penalty(grid):
    n, score = len(grid), 0
    for row in grid:
        run, last = 1, row[0]
        for cell in row[1:]:
            if cell == last:
                run += 1
            else:
                if run >= 5:
                    score += run - 2
                run, last = 1, cell
        if run >= 5:
            score += run - 2
    for c in range(n):
        run, last = 1, grid[0][c]
        for r in range(1, n):
            if grid[r][c] == last:
                run += 1
            else:
                if run >= 5:
                    score += run - 2
                run, last = 1, grid[r][c]
        if run >= 5:
            score += run - 2
    for r in range(n - 1):
        for c in range(n - 1):
            if grid[r][c] == grid[r][c + 1] == grid[r + 1][c] == grid[r + 1][c + 1]:
                score += 3
    pattern = [True, False, True, True, True, False, True, False, False, False, False]
    reverse = list(reversed(pattern))
    for r in range(n):
        for c in range(n - 10):
            seq = grid[r][c:c + 11]
            if seq == pattern or seq == reverse:
                score += 40
    for c in range(n):
        for r in range(n - 10):
            seq = [grid[r + i][c] for i in range(11)]
            if seq == pattern or seq == reverse:
                score += 40
    dark = sum(cell for row in grid for cell in row)
    score += abs(dark * 20 - n * n * 10) // (n * n) * 10
    return score


def matrix(text):
    """Return a square list of booleans, True for dark modules."""
    version = _version_for(len(text.encode("utf-8")))
    n = _size(version)
    reserved = [[False] * n for _ in range(n)]
    base = [[False] * n for _ in range(n)]
    _finder(base, reserved, 0, 0)
    _finder(base, reserved, 0, n - 7)
    _finder(base, reserved, n - 7, 0)
    _align(base, reserved, version)
    for i in range(n):
        if not reserved[6][i]:
            base[6][i] = i % 2 == 0
            reserved[6][i] = True
        if not reserved[i][6]:
            base[i][6] = i % 2 == 0
            reserved[i][6] = True
    _place_version(base, reserved, version)
    dummy = [row[:] for row in base]
    dummy_res = [row[:] for row in reserved]
    _place_format(dummy, dummy_res, 0)
    reserved = dummy_res
    bits = "".join(format(b, "08b") for b in _codewords(text, version))
    leftover = n * n - sum(cell for row in reserved for cell in row)
    bits += "0" * max(0, leftover - len(bits))
    best, best_score = None, None
    for mask in range(8):
        grid = [row[:] for row in base]
        _place_format(grid, [row[:] for row in reserved], mask)
        index, upward, col = 0, True, n - 1
        while col > 0:
            if col == 6:
                col -= 1
            rows = range(n - 1, -1, -1) if upward else range(n)
            for row in rows:
                for dc in (0, -1):
                    c = col + dc
                    if reserved[row][c]:
                        continue
                    dark = index < len(bits) and bits[index] == "1"
                    index += 1
                    if _mask_fn(mask, row, c):
                        dark = not dark
                    grid[row][c] = dark
            upward = not upward
            col -= 2
        score = _penalty(grid)
        if best_score is None or score < best_score:
            best, best_score = grid, score
    return best


def svg(text, scale=6, border=4):
    grid = matrix(text)
    n = len(grid)
    dim = (n + border * 2) * scale
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {dim} {dim}" width="{dim}" height="{dim}" role="img">',
             f'<rect width="{dim}" height="{dim}" fill="#fff"/>']
    for r, row in enumerate(grid):
        for c, dark in enumerate(row):
            if dark:
                parts.append(f'<rect x="{(c + border) * scale}" y="{(r + border) * scale}" width="{scale}" height="{scale}" fill="#000"/>')
    parts.append("</svg>")
    return "".join(parts)
