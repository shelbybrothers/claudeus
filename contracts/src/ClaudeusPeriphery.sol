// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/*
 * Claudeus periphery: three small contracts that sit around the engine and never replace it.
 *
 *   ClaudeusRunner   try a list of candidate cycles in one transaction, keep the first that pays.
 *   ClaudeusDesk     let anyone run cycles for an owner and keep a share of the profit as a bounty.
 *   FeeSplitter  split whatever the engine's treasury receives between fixed payees, pull only.
 *
 * None of them can move a caller's funds. The engine still validates every route, still pays the caller
 * directly or this desk, and still reverts a cycle that does not end in profit. These add sequencing,
 * a bounty and a split; they add no new way to lose money beyond the gas of a failed transaction.
 */

interface IClaudeus {
    function arb(
        address[] calldata pools,
        address start,
        uint256 amountIn,
        uint256 minProfit,
        address to,
        uint256 deadline
    ) external returns (uint256 profit, uint256 fee);

    function paused() external view returns (bool);
    function feeBps() external view returns (uint16);
    function treasury() external view returns (address);
}

/// @dev transfer() that accepts tokens returning nothing and rejects tokens returning false or having no code.
///      Same helper the engine uses, so a token the engine can pay is a token these can pay.
library SafePay {
    error TransferFailed(address token);

    function pay(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        bool ok;
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, 0xa9059cbb00000000000000000000000000000000000000000000000000000000) // transfer(address,uint256)
            mstore(add(p, 4), and(to, 0xffffffffffffffffffffffffffffffffffffffff))
            mstore(add(p, 36), amount)
            ok := call(gas(), token, 0, p, 68, 0, 32)
            switch returndatasize()
            case 0 { ok := and(ok, gt(extcodesize(token), 0)) }
            default { ok := and(ok, and(iszero(lt(returndatasize(), 32)), eq(mload(0), 1))) }
        }
        if (!ok) revert TransferFailed(token);
    }

    function balance(address token, address who) internal view returns (uint256 amount) {
        (bool ok, bytes memory out) = token.staticcall(abi.encodeWithSelector(0x70a08231, who)); // balanceOf(address)
        if (!ok || out.length < 32) revert TransferFailed(token);
        amount = abi.decode(out, (uint256));
    }
}

/* ------------------------------------------------------------------------------------------------ ClaudeusRunner */

/// @notice Tries candidate cycles in order and keeps the first one that pays. One transaction, one winner.
///         The board changes between blocks, so the route you quoted may be gone by the time you land. Send the
///         next best ones behind it instead of losing the whole attempt.
/// @dev Holds nothing: the engine pays `to` directly on the winning candidate. A candidate that reverts for any
///      reason (gap closed, partial fill, someone else took it) is skipped, and if none pay the whole call reverts
///      with NoneProfitable, so the caller spends gas and nothing else.
///
///      Every attempt runs under its own gas cap. Without one, a single candidate whose first pool fills partially
///      walks the tick bitmap to the price limit, eats 63/64 of everything left, and the candidates behind it are
///      never tried. With the cap, that candidate costs at most `gasPerCandidate`, fails, and the loop moves on.
///      Before each attempt the runner checks it can hand over the whole cap (63/64 rule included), so a run that
///      is simply short of gas says NotEnoughGas instead of passing a starved attempt off as "nothing paid".
contract ClaudeusRunner {
    IClaudeus public immutable engine;

    uint256 public constant MAX_CANDIDATES = 16;
    /// @dev Below this a real cycle cannot finish: a 2 hop arb measured about 325k gas on a mainnet fork and a
    ///      4 hop one about 512k (contracts/gas.json). Callers should pass 800k or more.
    uint256 public constant MIN_CANDIDATE_GAS = 300_000;
    /// @dev Gas the runner keeps for itself after the winning attempt: the event and the return.
    uint256 public constant GAS_RESERVE = 40_000;

    event Ran(address indexed caller, address indexed to, uint256 index, address start, uint256 profit, uint256 fee);

    error NoCandidates();
    error TooManyCandidates();
    error LengthMismatch();
    /// @param tried       candidates attempted
    /// @param outOfGas    how many of them failed with no revert data, which is what running out of their cap
    ///                    looks like. If this is most of `tried`, raise gasPerCandidate rather than giving up.
    error NoneProfitable(uint256 tried, uint256 outOfGas);
    error NotEnoughGas(uint256 tried);
    error GasPerCandidateTooLow();
    error BadRecipient();
    error ZeroAddress();

    constructor(address engine_) {
        if (engine_ == address(0)) revert ZeroAddress();
        engine = IClaudeus(engine_);
    }

    /// @param routes          candidate routes, best first. Each is a route the engine would accept on its own.
    /// @param starts          the start token of each candidate (USDG or WETH).
    /// @param amounts         the size of each candidate, in the start token's units.
    /// @param minProfits      what `to` must receive for that candidate to count, after the protocol fee.
    /// @param to              who receives the profit of the winning candidate. The engine pays it directly.
    /// @param gasPerCandidate the most gas any one attempt may burn. 800k covers a 4 hop cycle with room to spare.
    /// @return index          which candidate paid, profit and fee as the engine reported them.
    function runFirstProfitable(
        address[][] calldata routes,
        address[] calldata starts,
        uint256[] calldata amounts,
        uint256[] calldata minProfits,
        address to,
        uint256 deadline,
        uint256 gasPerCandidate
    ) external returns (uint256 index, uint256 profit, uint256 fee) {
        uint256 n = routes.length;
        if (n == 0) revert NoCandidates();
        if (n > MAX_CANDIDATES) revert TooManyCandidates();
        if (starts.length != n || amounts.length != n || minProfits.length != n) revert LengthMismatch();
        // the engine refuses to pay itself, but it cannot know about this contract: profit sent here would be stuck
        if (to == address(0) || to == address(this)) revert BadRecipient();
        if (gasPerCandidate < MIN_CANDIDATE_GAS) revert GasPerCandidateTooLow();

        // enough left to give an attempt its full cap after the 63/64 rule, and still finish afterwards
        uint256 needed = (gasPerCandidate * 64) / 63 + GAS_RESERVE;
        uint256 outOfGas;
        for (uint256 i; i < n; ++i) {
            if (gasleft() < needed) revert NotEnoughGas(i);
            try engine.arb{gas: gasPerCandidate}(routes[i], starts[i], amounts[i], minProfits[i], to, deadline)
            returns (uint256 p, uint256 f) {
                emit Ran(msg.sender, to, i, starts[i], p, f);
                return (i, p, f);
            } catch (bytes memory reason) {
                // this candidate did not pay: the gap closed, a pool filled partially, or the route went stale.
                // Empty revert data is what exhausting its own cap looks like; count it so the caller can tell.
                if (reason.length == 0) ++outOfGas;
            }
        }
        revert NoneProfitable(n, outOfGas);
    }
}

/* -------------------------------------------------------------------------------------------------- ClaudeusDesk */

/// @notice A desk that pays a bounty for work. Anyone the owner allows (or anyone at all, if the desk is open)
///         can run a cycle through it; the desk keeps the profit, credits the runner a share of it as a bounty,
///         and credits the rest to the owner. Both sides withdraw what they are owed themselves.
/// @dev The desk never holds a balance it has not booked: every token it receives from a cycle is credited to
///      the runner and the owner in the same call. `sweep` only moves the surplus that no cycle booked.
///
///      Who this is for: keepers you run or pay, such as your own bots or an automaton whose budget comes from its
///      bounty. The engine is permissionless, so a stranger can always call it directly and keep 90% of a cycle's
///      profit, which is more than any bounty here. Open mode therefore does not attract outside keepers by itself;
///      leave the desk closed and allow the runners you trust.
contract ClaudeusDesk {
    IClaudeus public immutable engine;

    address public owner;
    address public pendingOwner;
    /// @notice Share of each cycle's profit credited to whoever ran it, in basis points. Cap 50%.
    uint16 public bountyBps;
    uint16 public constant MAX_BOUNTY_BPS = 5000;
    /// @notice When false only allowed runners may call run(). The owner can always call it.
    bool public open;
    bool public paused;

    mapping(address runner => bool allowed) public runner;
    /// @notice token => account => amount the account may withdraw.
    mapping(address token => mapping(address account => uint256 amount)) public claimable;
    /// @notice token => total credited and not yet withdrawn. Anything above this is surplus.
    mapping(address token => uint256 amount) public booked;

    event Ran(address indexed caller, address indexed start, uint256 profit, uint256 bounty, uint256 toOwner);
    event Claimed(address indexed token, address indexed account, uint256 amount);
    event BountySet(uint16 bountyBps);
    event OpenSet(bool open);
    event PausedSet(bool paused);
    event RunnerSet(address indexed runner, bool allowed);
    event Swept(address indexed token, address indexed to, uint256 amount);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error NotPendingOwner();
    error NotRunner();
    error IsPaused();
    error BountyTooHigh();
    error ZeroAddress();
    error NothingToClaim();
    error NoSurplus();
    error RenounceDisabled();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address engine_, address owner_, uint16 bountyBps_) {
        if (engine_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        if (bountyBps_ > MAX_BOUNTY_BPS) revert BountyTooHigh();
        engine = IClaudeus(engine_);
        owner = owner_;
        bountyBps = bountyBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit BountySet(bountyBps_);
    }

    /// @notice Run a cycle for this desk. The engine pays the desk; the desk credits you the bounty.
    /// @dev The amount credited is the balance the desk actually gained, not what the engine reported, so a token
    ///      that moves less than it says cannot credit more than arrived.
    function run(address[] calldata pools, address start, uint256 amountIn, uint256 minProfit, uint256 deadline)
        external
        returns (uint256 profit, uint256 bounty)
    {
        if (paused) revert IsPaused();
        if (!open && msg.sender != owner && !runner[msg.sender]) revert NotRunner();

        uint256 before = SafePay.balance(start, address(this));
        engine.arb(pools, start, amountIn, minProfit, address(this), deadline);
        profit = SafePay.balance(start, address(this)) - before;

        bounty = (profit * bountyBps) / 10_000;
        uint256 toOwner = profit - bounty;
        if (bounty != 0) claimable[start][msg.sender] += bounty;
        if (toOwner != 0) claimable[start][owner] += toOwner;
        booked[start] += profit;
        emit Ran(msg.sender, start, profit, bounty, toOwner);
    }

    /// @notice Withdraw everything this desk owes you in `token`.
    function claim(address token) external returns (uint256 amount) {
        amount = claimable[token][msg.sender];
        if (amount == 0) revert NothingToClaim();
        claimable[token][msg.sender] = 0;
        booked[token] -= amount;
        SafePay.pay(token, msg.sender, amount);
        emit Claimed(token, msg.sender, amount);
    }

    /// @notice Move tokens that no cycle booked (someone sent them here by mistake). Never touches what is owed.
    function sweep(address token, address to) external onlyOwner returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        uint256 held = SafePay.balance(token, address(this));
        uint256 owed = booked[token];
        if (held <= owed) revert NoSurplus();
        amount = held - owed;
        SafePay.pay(token, to, amount);
        emit Swept(token, to, amount);
    }

    function setBounty(uint16 newBountyBps) external onlyOwner {
        if (newBountyBps > MAX_BOUNTY_BPS) revert BountyTooHigh();
        bountyBps = newBountyBps;
        emit BountySet(newBountyBps);
    }

    function setOpen(bool isOpen) external onlyOwner {
        open = isOpen;
        emit OpenSet(isOpen);
    }

    function setPaused(bool isPaused) external onlyOwner {
        paused = isPaused;
        emit PausedSet(isPaused);
    }

    function setRunner(address who, bool allowed) external onlyOwner {
        if (who == address(0)) revert ZeroAddress();
        runner[who] = allowed;
        emit RunnerSet(who, allowed);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, pendingOwner);
        owner = pendingOwner;
        pendingOwner = address(0);
    }

    /// @dev A desk with no owner could never be paused or swept, and the claims of others would still sit in it.
    function renounceOwnership() external pure {
        revert RenounceDisabled();
    }
}

/* ------------------------------------------------------------------------------------------------ FeeSplitter */

/// @notice Splits whatever it receives between fixed payees by share. Point the engine's treasury at it and the
///         protocol fee arrives here in whatever token the cycle started in.
/// @dev Payees and shares are set once, in the constructor, and can never change. Withdrawals are pull only, so a
///      payee that cannot receive a token blocks nobody else. Accounting is per token and needs no deposit hook.
contract FeeSplitter {
    address[] private _payees;
    mapping(address payee => uint256 share) public shares;
    uint256 public immutable totalShares;

    /// @notice token => total already released to everyone.
    mapping(address token => uint256 amount) public totalReleased;
    /// @notice token => payee => amount already released to that payee.
    mapping(address token => mapping(address payee => uint256 amount)) public released;

    event Released(address indexed token, address indexed payee, uint256 amount);

    error NoPayees();
    error LengthMismatch();
    error ZeroAddress();
    error ZeroShare();
    error DuplicatePayee();
    error NotAPayee();
    error NothingDue();

    constructor(address[] memory payees_, uint256[] memory shares_) {
        uint256 n = payees_.length;
        if (n == 0) revert NoPayees();
        if (shares_.length != n) revert LengthMismatch();
        uint256 total;
        for (uint256 i; i < n; ++i) {
            address p = payees_[i];
            if (p == address(0)) revert ZeroAddress();
            if (shares_[i] == 0) revert ZeroShare();
            if (shares[p] != 0) revert DuplicatePayee();
            shares[p] = shares_[i];
            _payees.push(p);
            total += shares_[i];
        }
        totalShares = total;
    }

    function payees() external view returns (address[] memory) {
        return _payees;
    }

    function payeeCount() external view returns (uint256) {
        return _payees.length;
    }

    /// @notice How much `payee` can withdraw of `token` right now.
    function releasable(address token, address payee) public view returns (uint256) {
        uint256 share = shares[payee];
        if (share == 0) return 0;
        uint256 lifetime = SafePay.balance(token, address(this)) + totalReleased[token];
        return (lifetime * share) / totalShares - released[token][payee];
    }

    /// @notice Withdraw `payee`'s share of `token`. Anyone may call it; the money always goes to the payee.
    function release(address token, address payee) external returns (uint256 amount) {
        if (shares[payee] == 0) revert NotAPayee();
        amount = releasable(token, payee);
        if (amount == 0) revert NothingDue();
        released[token][payee] += amount;
        totalReleased[token] += amount;
        SafePay.pay(token, payee, amount);
        emit Released(token, payee, amount);
    }

    /// @notice Release `token` to every payee in one call. Convenience only: if one payee cannot receive the token,
    ///         this reverts for everyone, and release(token, payee) still works for each of the others.
    function releaseAll(address token) external returns (uint256 total) {
        uint256 n = _payees.length;
        for (uint256 i; i < n; ++i) {
            address p = _payees[i];
            uint256 amount = releasable(token, p);
            if (amount == 0) continue;
            released[token][p] += amount;
            totalReleased[token] += amount;
            SafePay.pay(token, p, amount);
            emit Released(token, p, amount);
            total += amount;
        }
    }
}
