// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Standard-behaving 6-decimal token (like fUSD).
contract MockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transferFrom(address f, address t, uint256 a) external virtual returns (bool) {
        require(allowance[f][msg.sender] >= a, "allowance");
        require(balanceOf[f] >= a, "balance");
        allowance[f][msg.sender] -= a;
        _move(f, t, a);
        return true;
    }

    function _move(address f, address t, uint256 a) internal {
        balanceOf[f] -= a;
        balanceOf[t] += a;
    }
}

/// Burns 1% on transfer: the recipient receives less than requested.
contract FeeToken is MockERC20 {
    function transferFrom(address f, address t, uint256 a) external override returns (bool) {
        allowance[f][msg.sender] -= a;
        uint256 fee = a / 100;
        balanceOf[f] -= a;
        balanceOf[t] += a - fee;
        return true;
    }
}

/// Returns false instead of reverting.
contract FalseToken is MockERC20 {
    function transferFrom(address, address, uint256) external pure override returns (bool) {
        return false;
    }
}

/// Returns no data (USDT-style).
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external {
        allowance[msg.sender][s] = a;
    }

    function transferFrom(address f, address t, uint256 a) external {
        allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[t] += a;
    }
}

interface IPayTarget {
    function pay(bytes32 key) external;
    function markPaid(bytes32 key, bytes32 h) external;
}

/// Calls back into the anchor during transferFrom.
contract ReentrantToken is MockERC20 {
    IPayTarget public target;
    bytes32 public key;
    bool public reentered;
    bool public reenterBlocked;

    function arm(IPayTarget t, bytes32 k) external {
        target = t;
        key = k;
    }

    function transferFrom(address f, address t, uint256 a) external override returns (bool) {
        allowance[f][msg.sender] -= a;
        _move(f, t, a);
        if (address(target) != address(0) && !reentered) {
            reentered = true;
            try target.pay(key) {}
            catch {
                reenterBlocked = true;
            }
        }
        return true;
    }
}
