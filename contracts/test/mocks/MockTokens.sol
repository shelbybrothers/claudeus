// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Plain ERC20 with everything in storage, so every instance has the same runtime code hash (the unit tests
///         use that hash as the "Robinhood stock token" code hash).
contract MockToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external virtual returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @notice Same behaviour, different runtime code, so a different code hash: the "memecoin wearing a ticker".
contract MockOtherToken is MockToken {
    constructor() MockToken("Other", "OTHER", 18) {}

    function other() external pure returns (uint256) {
        return 42;
    }
}

/// @notice USDT style: transfer returns nothing.
contract MockNoBoolToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// @notice Returns false (and moves nothing) when `failFrom` sends.
contract MockFalseToken is MockToken {
    address public failFrom;

    constructor() MockToken("False", "FALSE", 18) {}

    function setFailFrom(address a) external {
        failFrom = a;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        if (msg.sender == failFrom) return false;
        _move(msg.sender, to, amount);
        return true;
    }
}

interface IEngineForReentry {
    function arb(address[] calldata, address, uint256, uint256, address, uint256) external returns (uint256, uint256);
    function quote(address[] calldata, address, uint256) external returns (uint256, uint256);
    function quoteMany(address[][] calldata, address[] calldata, uint256[] calldata)
        external
        returns (uint256[] memory, uint256[] memory, bool[] memory);
    function uniswapV3SwapCallback(int256, int256, bytes calldata) external;
    function rescue(address, address, uint256) external;
}

/// @notice A token that, while armed, calls back into the engine from inside its own transfer and records how the
///         engine answered. It never reverts itself, so the outer cycle carries on and the test can read the answer.
contract ReentrantToken is MockToken {
    enum Mode {
        Off,
        Arb,
        Quote,
        QuoteMany,
        Callback,
        Rescue
    }

    Mode public mode;
    address public engine;
    address[] internal _pools;
    address internal _start;
    bool public attempted;
    bool public reentered;
    bytes public lastRevert;

    constructor() MockToken("Reentrant", "REENTER", 18) {}

    function arm(Mode m, address engine_, address[] calldata pools_, address start_) external {
        mode = m;
        engine = engine_;
        _pools = pools_;
        _start = start_;
        attempted = false;
        reentered = false;
        delete lastRevert;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        _move(msg.sender, to, amount);
        _poke();
        return true;
    }

    function _poke() internal {
        Mode m = mode;
        if (m == Mode.Off || attempted) return;
        attempted = true;
        IEngineForReentry e = IEngineForReentry(engine);
        if (m == Mode.Arb) {
            try e.arb(_pools, _start, 1e6, 0, address(this), block.timestamp) {
                reentered = true;
            } catch (bytes memory r) {
                lastRevert = r;
            }
        } else if (m == Mode.Quote) {
            try e.quote(_pools, _start, 1e6) {
                reentered = true;
            } catch (bytes memory r) {
                lastRevert = r;
            }
        } else if (m == Mode.QuoteMany) {
            address[][] memory routes = new address[][](1);
            routes[0] = _pools;
            address[] memory starts = new address[](1);
            starts[0] = _start;
            uint256[] memory amounts = new uint256[](1);
            amounts[0] = 1e6;
            try e.quoteMany(routes, starts, amounts) {
                reentered = true;
            } catch (bytes memory r) {
                lastRevert = r;
            }
        } else if (m == Mode.Rescue) {
            try e.rescue(_start, address(this), 1) {
                reentered = true;
            } catch (bytes memory r) {
                lastRevert = r;
            }
        } else if (m == Mode.Callback) {
            try e.uniswapV3SwapCallback(1e18, -1e18, "") {
                reentered = true;
            } catch (bytes memory r) {
                lastRevert = r;
            }
        }
    }
}
